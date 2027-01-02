use super::*;
use std::io::Cursor;

fn atom(name: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat()
}

/// A header whose times are `before` bytes behind the two dates, which are twice as wide in version 1 like the duration.
fn header(name: &[u8; 4], wide: bool, before: &[u32], duration: u32) -> Vec<u8> {
    let dates = if wide { 16 } else { 8 };
    let before = before.iter().flat_map(|number| number.to_be_bytes()).collect::<Vec<_>>();
    let high = if wide { &[0; 4][..] } else { &[] };
    atom(name, &[&[u8::from(wide), 0, 0, 0][..], &vec![0; dates], &before, high, &duration.to_be_bytes(), &[9; 12]].concat())
}

fn track_with(wide: bool, kind: &[u8; 4], runs: &[[u32; 2]], extra: &[u8]) -> Vec<u8> {
    let length: u32 = runs.iter().map(|[count, length]| count * length).sum();
    let runs = [&[0, runs.len() as u32][..], runs.as_flattened()].concat().into_iter().flat_map(u32::to_be_bytes).collect::<Vec<_>>();
    let table = atom(b"minf", &atom(b"stbl", &[atom(b"stts", &runs), atom(b"stsz", &[5; 12])].concat()));
    let media = [header(b"mdhd", wide, &[90_000], length), atom(b"hdlr", &[&[0; 8][..], kind, &[0; 12]].concat()), table].concat();
    atom(b"trak", &[header(b"tkhd", wide, &[1, 0], length / 9), extra.to_vec(), atom(b"mdia", &media)].concat())
}

fn track(wide: bool, kind: &[u8; 4], runs: &[[u32; 2]]) -> Vec<u8> {
    track_with(wide, kind, runs, &[])
}

/// An index as the recorder writes it: 10000 units a second for the whole, 90000 for the frames, and a track with its notes.
pub fn index(wide: bool, runs: &[[u32; 2]]) -> Vec<u8> {
    let length: u32 = runs.iter().map(|[count, length]| count * length).sum();
    atom(b"moov", &[header(b"mvhd", wide, &[10_000], length / 9), track(wide, b"meta", &[[1, 0]]), track(wide, b"vide", runs)].concat())
}

const FRAMES: &[u8] = b"\0\0\0\x0cmdat\x01\x02\x03\x04";

/// What a file is once its last frame was made to stay until `played`.
fn played(file: &[u8], played: Duration) -> Vec<u8> {
    let mut file = file.to_vec();
    if let Some((at, bytes)) = change(&mut Cursor::new(&file), played).unwrap() {
        let at = at as usize;
        file.resize(file.len().max(at + bytes.len()), 0);
        file[at..at + bytes.len()].copy_from_slice(&bytes);
    }
    file
}

#[test]
fn a_file_is_changed_as_a_whole_or_not_at_all() {
    let directory = std::env::temp_dir().join(format!("e2e-mp4-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).unwrap();
    let (path, unrelated) = (directory.join("video.mp4"), directory.join("video.mp4.part"));
    let (before, after) = (index(false, &[[1, 9000], [1, 900]]), index(false, &[[1, 9000], [1, 441_000]]));
    std::fs::write(&path, &before).unwrap();
    // An unrelated .part file beside it is never overwritten or removed.
    std::fs::write(&unrelated, b"keep").unwrap();
    play_for(&path, Duration::from_secs(5)).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), after);
    assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep");
    assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 2, "only the video and unrelated file remain");
    std::fs::remove_dir_all(&directory).unwrap();
}

#[test]
fn a_recording_plays_only_with_its_index() {
    let cut_off = [atom(b"ftyp", b"isom"), atom(b"mdat", &[7; 100])].concat();
    let whole = [cut_off.clone(), index(false, &[[1, 225_000]])].concat();
    assert_eq!(duration_ms(&mut Cursor::new(&whole)).unwrap(), Some(2500.0));
    assert_eq!(duration_ms(&mut Cursor::new(&cut_off)).unwrap(), None);
    // The recorder reserves the size of its data and fills it in at the end.
    let growing = [atom(b"ftyp", b"isom"), [&900u32.to_be_bytes()[..], b"mdat", &[7; 20]].concat()].concat();
    assert_eq!(duration_ms(&mut Cursor::new(&growing)).unwrap(), None);
    // A size of 64 bits that no file has, behind another box.
    let endless = [atom(b"ftyp", b"isom"), [&1u32.to_be_bytes()[..], b"mdat", &[0xff; 8]].concat()].concat();
    assert_eq!(duration_ms(&mut Cursor::new(&endless)).unwrap(), None);
}

/// The one before it lasted a moment when the screen came to rest, and long when the screen changed right before the end.
#[test]
fn the_last_frame_stays_until_the_recording_ended() {
    for wide in [false, true] {
        for (before, after) in [([[1, 9000], [1, 900]], [[1, 9000], [1, 441_000]]), ([[1, 9000], [1, 2_700_000]], [[1, 9000], [1, 441_000]])] {
            let file = [index(wide, &before), atom(b"free", &[0; 40]), FRAMES.to_vec()].concat();
            let expected = [index(wide, &after), atom(b"free", &[0; 40]), FRAMES.to_vec()].concat();
            let changed = played(&file, Duration::from_secs(5));
            assert_eq!(changed, expected, "wide: {wide}, {before:?}");
            assert_eq!(duration_ms(&mut Cursor::new(&changed)).unwrap(), Some(5000.0));
        }
    }
}

/// It needs an entry of its own then, and no other box of the file may move for that.
#[test]
fn a_last_frame_that_lasted_as_long_as_the_one_before_it_makes_the_index_longer() {
    let (before, after) = (index(false, &[[3, 900]]), index(false, &[[2, 900], [1, 448_200]]));
    let gap = |size: usize| atom(b"free", &vec![0; size - 8]);
    let cases = [
        ("a gap", [before.clone(), gap(40), FRAMES.to_vec()], [after.clone(), gap(32), FRAMES.to_vec()]),
        ("a gap as large as the entry", [before.clone(), gap(8), FRAMES.to_vec()], [after.clone(), vec![], FRAMES.to_vec()]),
        ("the end of the file", [FRAMES.to_vec(), before.clone(), vec![]], [FRAMES.to_vec(), after, vec![]]),
        ("a gap too small for what is left of it", [before.clone(), gap(12), FRAMES.to_vec()], [before.clone(), gap(12), FRAMES.to_vec()]),
        ("no room", [before.clone(), FRAMES.to_vec(), vec![]], [before, FRAMES.to_vec(), vec![]]),
    ];
    for (behind, file, expected) in cases {
        assert_eq!(played(&file.concat(), Duration::from_secs(5)), expected.concat(), "{behind} is behind the index");
    }
}

#[test]
fn a_file_that_cannot_end_then_is_left_as_it_is() {
    let whole = index(false, &[[1, 9000], [1, 900]]);
    let at = |name: &[u8; 4]| whole.windows(4).rposition(|found| found == name).unwrap() + 4;
    let with = |place: usize, bytes: &[u8]| [&whole[..place], bytes, &whole[place + bytes.len()..]].concat();
    let with_edts = atom(
        b"moov",
        &[
            header(b"mvhd", false, &[10_000], 9900 / 9),
            track(false, b"meta", &[[1, 0]]),
            track_with(false, b"vide", &[[1, 9000], [1, 900]], &atom(b"edts", &[0; 12])),
        ]
        .concat(),
    );
    let cases = [
        ("the frame before it is as long", whole.clone(), Duration::from_millis(100)),
        ("no time passed", whole.clone(), Duration::ZERO),
        ("its time has no room in 32 bits", whole.clone(), Duration::from_secs(50_000)),
        ("no frames", index(false, &[]), Duration::from_secs(5)),
        ("more frames than the table holds", with(at(b"stts") + 4, &[0xff; 4]), Duration::from_secs(5)),
        ("fewer frames than the table holds", with(at(b"stts") + 4, &1u32.to_be_bytes()), Duration::from_secs(5)),
        ("a table of a version to come", with(at(b"stts"), &[1]), Duration::from_secs(5)),
        ("no units", with(at(b"mdhd") + 12, &[0; 4]), Duration::from_secs(5)),
        ("a version to come", with(at(b"tkhd"), &[2]), Duration::from_secs(5)),
        ("a box larger than the one it is in", with(at(b"stbl") - 8, &[0xff; 4]), Duration::from_secs(5)),
        ("an edit list", with_edts, Duration::from_secs(5)),
        ("sound alone", with(at(b"hdlr") + 8, b"soun"), Duration::from_secs(5)),
    ];
    for (reason, file, time) in cases {
        assert_eq!(played(&file, time), file, "{reason}");
    }
}

/// Every length it can be cut off at, and every byte of it spoiled: none makes this panic, or changes how long the file is.
#[test]
fn a_spoiled_file_is_read_without_harm() {
    let whole = [index(true, &[[1, 9000], [1, 900]]), atom(b"free", &[0; 40]), FRAMES.to_vec()].concat();
    for at in 0..whole.len() {
        let cut_off = &whole[..at];
        assert_eq!(played(cut_off, Duration::from_secs(5)).len(), at);
        for byte in [0, 1, 7, 0x7f, 0xff] {
            let mut spoiled = whole.clone();
            spoiled[at] = byte;
            assert_eq!(played(&spoiled, Duration::from_secs(5)).len(), whole.len(), "{byte} at {at}");
            duration_ms(&mut Cursor::new(&spoiled)).unwrap();
        }
    }
}
