//! How long an MP4 plays. Android's recorder takes a frame only when the screen changes, and gives the last one the length of
//! the frame before it, so a screen that rests at the end plays for a moment, or for far too long.

use std::fs::{self, File};
use std::io::{Read, Result, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::Path;
use std::time::Duration;

/// The largest index an hour of video has, and far more than any test records.
const MOST_INDEX: u64 = 64 << 20;

/// A box of the file itself: where it starts, how long its header is, and where it ends.
struct Atom {
    name: [u8; 4],
    at: u64,
    head: u64,
    end: u64,
}

impl Atom {
    /// The box at `at` of a file that ends at `end`, or `None` when it does not fit in there.
    fn read(file: &mut (impl Read + Seek), at: u64, end: u64) -> Result<Option<Self>> {
        if end.saturating_sub(at) < 8 {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(at))?;
        let [a, b, c, d, name @ ..] = read_array::<8>(file)?;
        let (head, size) = match u32::from_be_bytes([a, b, c, d]) {
            0 => (8, end - at),
            1 if end - at >= 16 => (16, u64::from_be_bytes(read_array(file)?)),
            size => (8, u64::from(size)),
        };
        Ok((size >= head && size <= end - at).then(|| Self { name, at, head, end: at + size }))
    }

    /// The index of a file, which one that was cut off has none of.
    fn index(file: &mut (impl Read + Seek), end: u64) -> Result<Option<Self>> {
        let mut at = 0;
        while let Some(atom) = Self::read(file, at, end)? {
            if &atom.name == b"moov" {
                return Ok(Some(atom));
            }
            at = atom.end;
        }
        Ok(None)
    }

    fn body(&self, file: &mut (impl Read + Seek)) -> Result<Vec<u8>> {
        let mut body = vec![0; (self.end - self.at - self.head).min(MOST_INDEX) as usize];
        file.seek(SeekFrom::Start(self.at + self.head))?;
        file.read_exact(&mut body)?;
        Ok(body)
    }
}

fn read_array<const N: usize>(file: &mut impl Read) -> Result<[u8; N]> {
    let mut bytes = [0; N];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// How many milliseconds an MP4 plays. `None` when it has no index, as a recording that was cut off.
pub fn duration_ms(file: &mut (impl Read + Seek)) -> Result<Option<f64>> {
    let end = file.seek(SeekFrom::End(0))?;
    let Some(index) = Atom::index(file, end)? else { return Ok(None) };
    let index = index.body(file)?;
    Ok(movie_duration(&index))
}

fn movie_duration(index: &[u8]) -> Option<f64> {
    let (scale, duration) = clock(index, &find(index, 0..index.len(), b"mvhd")?)?;
    Some(number(index, &duration)? as f64 * 1000.0 / scale as f64)
}

/// Has the last frame of an MP4 stay until the video played for `played`. A file whose frames before that one take longer, or
/// whose index is not as the recorder writes it, is left as it is. So is one that could not be changed: the change is made in a
/// copy beside it, which then takes its place.
pub fn play_for(path: &Path, played: Duration) -> Result<()> {
    let Some((at, bytes)) = change(&mut File::open(path)?, played)? else { return Ok(()) };
    let (copy, mut file) = create_temp(path)?;
    let replaced = (|| {
        let mut src = File::open(path)?;
        file.set_permissions(src.metadata()?.permissions())?;
        std::io::copy(&mut src, &mut file)?;
        file.seek(SeekFrom::Start(at))?;
        file.write_all(&bytes)?;
        drop((src, file));
        fs::rename(&copy, path)
    })();
    replaced.inspect_err(|_| drop(fs::remove_file(&copy)))
}

fn create_temp(path: &Path) -> Result<(std::ffi::OsString, File)> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let pid = std::process::id();
    let mut open = File::options();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    loop {
        let mut copy = path.as_os_str().to_owned();
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        copy.push(format!(".{pid}-{n}.part"));
        match open.open(&copy) {
            Ok(file) => return Ok((copy, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

/// What `play_for` writes, and where.
fn change(file: &mut (impl Read + Seek), played: Duration) -> Result<Option<(u64, Vec<u8>)>> {
    let end = file.seek(SeekFrom::End(0))?;
    let Some(index) = Atom::index(file, end)? else { return Ok(None) };
    if index.head != 8 || index.end - index.at > MOST_INDEX {
        return Ok(None);
    }
    let Some(mut changed) = with_last_frame(index.body(file)?, played) else { return Ok(None) };
    let size = changed.len() as u64 + index.head;
    let grown = index.at + size - index.end;
    if grown > 0 && index.end != end {
        // The frames behind the index have to stay where they are, and the recorder leaves a gap in front of them.
        let Some(gap) = Atom::read(file, index.end, end)?.filter(|next| &next.name == b"free") else { return Ok(None) };
        match u32::try_from(gap.end - gap.at - grown) {
            Ok(0) => {}
            Ok(left @ 8..) => changed.extend([&left.to_be_bytes()[..], b"free"].concat()),
            _ => return Ok(None),
        }
    }
    Ok(Some((index.at, [&(size as u32).to_be_bytes()[..], b"moov", &changed].concat())))
}

/// The index with the time of the last frame changed in the frame's own table and in all three headers that sum it up. Longer
/// by one entry of that table when the last frame shared one.
fn with_last_frame(mut index: Vec<u8>, played: Duration) -> Option<Vec<u8>> {
    let whole = 0..index.len();
    // The recorder adds tracks of its own notes, which have no length.
    let track = boxes(&index, whole.clone()).find(|(name, track)| name == b"trak" && is_video(&index, track))?.1;
    if find(&index, track.clone(), b"edts").is_some() {
        return None;
    }
    let media = find(&index, track.clone(), b"mdia")?;
    let (media_scale, media_duration) = clock(&index, &find(&index, media.clone(), b"mdhd")?)?;
    let (movie_scale, movie_duration) = clock(&index, &find(&index, whole.clone(), b"mvhd")?)?;
    let information = find(&index, media.clone(), b"minf")?;
    let samples = find(&index, information.clone(), b"stbl")?;
    let times = find(&index, samples.clone(), b"stts")?;

    // Runs of frames that last equally long: how many, and how long each does.
    let (head, runs) = index[times.clone()].split_first_chunk::<8>()?;
    let count = number(head, &(4..8))?;
    if head[0] != 0 || count.checked_mul(8) != Some(runs.len() as u64) {
        return None;
    }
    let runs = runs.as_chunks::<8>().0.iter().map(|run| Some((number(run, &(0..4))?, number(run, &(4..8))?))).collect::<Option<Vec<_>>>()?;
    let &(last_count, last_length) = runs.last()?;
    let starts = runs.iter().try_fold(0u64, |sum, (count, length)| sum.checked_add(count * length))?.checked_sub(last_length)?;
    let total = units(played, media_scale)?;
    let length = total.checked_sub(starts).filter(|length| *length > 0)?;

    put(&mut index, &media_duration, total)?;
    let track_duration = duration_at(&index, &find(&index, track.clone(), b"tkhd")?, 20, 28)?;
    put(&mut index, &track_duration, units(played, movie_scale)?)?;
    let tracks = boxes(&index, whole).filter(|(name, _)| name == b"trak");
    let lengths = tracks.map(|(_, track)| number(&index, &duration_at(&index, &find(&index, track, b"tkhd")?, 20, 28)?));
    let longest = lengths.collect::<Option<Vec<_>>>()?.into_iter().max()?;
    put(&mut index, &movie_duration, longest)?;

    let end = times.end;
    if last_count == 1 {
        put(&mut index, &(end - 4..end), length)?;
    } else {
        put(&mut index, &(end - 8..end - 4), last_count.checked_sub(1)?)?;
        put(&mut index, &(times.start + 4..times.start + 8), count + 1)?;
        let run = [1u32.to_be_bytes(), u32::try_from(length).ok()?.to_be_bytes()].concat();
        index.splice(end..end, run);
        for around in [track, media, information, samples, times] {
            put(&mut index, &(around.start - 8..around.start - 4), around.len() as u64 + 16)?;
        }
    }
    Some(index)
}

fn is_video(index: &[u8], track: &Range<usize>) -> bool {
    let handler = find(index, track.clone(), b"mdia").and_then(|media| find(index, media, b"hdlr"));
    handler.is_some_and(|handler| index[handler].get(8..12) == Some(b"vide"))
}

/// The boxes side by side in a part of the index, each with where its content is. They end at one that does not fit.
fn boxes(index: &[u8], within: Range<usize>) -> impl Iterator<Item = ([u8; 4], Range<usize>)> {
    let mut at = within.start;
    std::iter::from_fn(move || {
        let (head, _) = index.get(at..within.end)?.split_first_chunk::<8>()?;
        let [a, b, c, d, name @ ..] = *head;
        let size = u32::from_be_bytes([a, b, c, d]) as usize;
        if size < 8 || size > within.end - at {
            return None;
        }
        let content = at + 8..at + size;
        at += size;
        Some((name, content))
    })
}

fn find(index: &[u8], within: Range<usize>, name: &[u8; 4]) -> Option<Range<usize>> {
    boxes(index, within).find(|found| &found.0 == name).map(|found| found.1)
}

/// The units per second of a header that has them, and where its duration in them is.
fn clock(index: &[u8], header: &Range<usize>) -> Option<(u64, Range<usize>)> {
    let duration = duration_at(index, header, 16, 24)?;
    let scale = number(index, &(duration.start - 4..duration.start))?;
    (scale > 0).then_some((scale, duration))
}

/// Where a header has its duration, which is twice as wide in version 1, as are the dates before it.
fn duration_at(index: &[u8], header: &Range<usize>, narrow: usize, wide: usize) -> Option<Range<usize>> {
    let (from, width) = match index[header.clone()].first()? {
        0 => (narrow, 4),
        1 => (wide, 8),
        _ => return None,
    };
    let at = header.start + from;
    (at + width <= header.end).then_some(at..at + width)
}

fn number(bytes: &[u8], at: &Range<usize>) -> Option<u64> {
    Some(bytes.get(at.clone())?.iter().fold(0, |number, byte| number << 8 | u64::from(*byte)))
}

/// Writes a number of four or eight bytes, and nothing when it needs more.
fn put(bytes: &mut [u8], at: &Range<usize>, number: u64) -> Option<()> {
    let place = bytes.get_mut(at.clone())?;
    match u32::try_from(number) {
        Ok(number) if place.len() == 4 => place.copy_from_slice(&number.to_be_bytes()),
        _ if place.len() == 8 => place.copy_from_slice(&number.to_be_bytes()),
        _ => return None,
    }
    Some(())
}

fn units(time: Duration, scale: u64) -> Option<u64> {
    u64::try_from(time.as_nanos().checked_mul(u128::from(scale))? / 1_000_000_000).ok()
}

#[cfg(test)]
pub mod tests;
