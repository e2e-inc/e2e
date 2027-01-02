//! Screen recordings, made by the device's own `screenrecord`.

use super::adb::{Device, Shell, said};
use super::{CLEANUP, RECONNECTS};
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome, VideoStartParams, VideoStopResult};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub mod mp4;
pub mod touches;

pub use touches::Touches;

const PID: &str = "e2e-pid=";
/// Followed by the recorder's process id: two machines may record one device, and neither may touch the other's file.
const REMOTE: &str = "/data/local/tmp/e2e-video-";
const POLL: Duration = Duration::from_millis(20);
/// The encoder starts in well under a second, and a busy emulator takes a few.
const FIRST_FRAME: Duration = Duration::from_secs(10);
/// A recorder that was gone before its interrupt says so over its own stream, a moment later at most.
const LAST_WORD: Duration = Duration::from_secs(1);
/// How long a recorder may take to finish its file, which it does in a fraction of a second.
const FINISHES: Duration = Duration::from_secs(5);

/// How far the recorder's interrupt got. It takes only one: another while it is still at its file leaves that without an index.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Interrupt {
    Unsent,
    /// It went out, and its answer was lost; wait until this deadline before sending another.
    Unsure(Instant),
    Sent,
}

/// A recording in progress. Ending it is done in steps that can each be asked for again, so a call that runs out of time
/// loses nothing.
pub struct Recording {
    device: Device,
    recorder: Shell,
    pid: u32,
    /// Whether the recorder stops after three minutes, whatever it is told.
    limited: bool,
    remote: String,
    path: PathBuf,
    interrupt: Interrupt,
    /// The last time the file was seen without a frame. The first one comes within a few hundredths of a second of that.
    started: Instant,
    /// When the recorder got its interrupt. One that ended by itself did so at a time no one knows.
    interrupted: Option<Instant>,
    /// The recorder's stream is gone. adbd then hangs up on the recorder, which ends it as an interrupt does.
    lost: bool,
}

impl Recording {
    /// Whoever holds `touches` restores it, whether the start works or not.
    pub fn start(device: &Device, params: &VideoStartParams, touches: &mut Touches, call: &Call) -> Outcome<Self> {
        let path = PathBuf::from(&params.path);
        if !path.is_absolute() || !path.parent().is_some_and(Path::is_dir) {
            return Err(DriverFailure::invalid_argument(format!("{}: {} is not an absolute path in a directory that exists", call.label(), params.path)));
        }
        if params.show_touches {
            touches.show(device, call)?;
        }
        // What a crash left behind goes once it is a day old, when no one can still want it.
        let command = format!(
            "limit=180; screenrecord --help 2>&1 | grep -q 'remove the time limit' && limit=0; find {REMOTE}*.mp4 -mtime +0 -exec rm -f {{}} \\; 2>/dev/null; rm -f {REMOTE}$$.mp4; echo {PID}$$:$limit; exec screenrecord --time-limit $limit {REMOTE}$$.mp4 2>&1"
        );
        let mut recorder = device.start(&command, call)?;
        let line = recorder.line_after(PID, call)?;
        let (pid, limit) = line.split_once(':').unwrap_or((&line, ""));
        let pid: u32 = pid.parse().map_err(|_| DriverFailure::engine(format!("{}: the recorder has no process id: {line}", call.label())))?;
        let mut recording = Self {
            device: device.clone(),
            recorder,
            pid,
            limited: limit != "0",
            remote: format!("{REMOTE}{pid}.mp4"),
            path,
            interrupt: Interrupt::Unsent,
            started: Instant::now(),
            interrupted: None,
            lost: false,
        };
        match recording.wait_for_frames(call) {
            Ok(()) => Ok(recording),
            Err(failure) => {
                recording.discard(call);
                Err(failure)
            }
        }
    }

    fn wait_for_frames(&mut self, call: &Call) -> Outcome<()> {
        let began = Instant::now();
        let mut files = self.device.sync(call)?;
        loop {
            let asked = Instant::now();
            // The file has a header once the encoder has a frame.
            if files.size(&self.remote, call)?.is_some_and(|size| size > 0) {
                return Ok(());
            }
            self.started = asked;
            if self.recorder.has_ended() {
                let output = self.recorder.wait_end(call)?.text();
                return Err(said(
                    call,
                    "the recorder ended",
                    output.trim_start_matches(PID).trim_start_matches(|char: char| char.is_ascii_digit() || char == ':').trim(),
                ));
            }
            if began.elapsed() >= FIRST_FRAME {
                return Err(DriverFailure::engine(format!("{}: the recorder wrote no frame", call.label())));
            }
            call.wait(POLL)?;
        }
    }

    /// Lets the recorder finish its file, which it does on an interrupt alone, and brings the file here. A failure that is
    /// retryable leaves the file on the device for the next stop.
    pub fn stop(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        loop {
            let failure = match self.finish(call) {
                Err(failure) if self.device.is_away(call) => failure,
                finished => return finished,
            };
            self.lost = true;
            if !self.device.wait_until_back(RECONNECTS, call)? {
                return Err(failure.retryable());
            }
        }
    }

    fn finish(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        if self.interrupt == Interrupt::Unsent && self.is_over() && self.limited {
            return Err(DriverFailure::engine(format!(
                "{}: the recording ended before it was stopped, since screenrecord on this Android stops after 3 minutes",
                call.label()
            ))
            .with_hint("record less than 3 minutes at a time"));
        }
        self.lost |= self.has_lost_stream();
        if !self.lost {
            self.end(call)?;
        }
        if self.lost {
            self.wait_for_file(call)?;
        }
        self.device.sync(call).and_then(|mut files| files.pull(&self.remote, &self.path, call))?;
        // A video with the wrong length is better than none.
        let _ = self.set_end();
        let duration = File::open(&self.path).and_then(|mut file| mp4::duration_ms(&mut file));
        let duration_ms = match duration {
            Ok(Some(duration)) => duration,
            Ok(None) => return Err(DriverFailure::engine(format!("{}: the recording has no index, so it does not play", call.label()))),
            Err(error) => return Err(DriverFailure::engine(format!("{}: could not read {}: {error}", call.label(), self.path.display()))),
        };
        self.clean(call);
        Ok(VideoStopResult { path: self.path.to_string_lossy().into_owned(), duration_ms })
    }

    /// Has the video end when the recording did. How long one went on after it lost its host is not known.
    fn set_end(&self) -> std::io::Result<()> {
        let Some(interrupted) = self.interrupted.filter(|_| !self.lost) else { return Ok(()) };
        mp4::play_for(&self.path, interrupted.duration_since(self.started))
    }

    /// Interrupts the recorder and waits until it ends, or its stream is lost.
    fn end(&mut self, call: &Call) -> Outcome<()> {
        loop {
            if let Interrupt::Unsure(until) = self.interrupt
                && Instant::now() >= until
            {
                self.interrupt = Interrupt::Unsent;
            }
            if self.interrupt == Interrupt::Unsent {
                self.send_interrupt(call)?;
            }
            let limited = match self.interrupt {
                Interrupt::Unsure(until) => call.capped(until.saturating_duration_since(Instant::now())),
                _ => call.clone(),
            };
            match self.recorder.wait_end(&limited) {
                Ok(_) => return Ok(()),
                // One that goes on for that long never got its interrupt.
                Err(failure) if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => {
                    if let Interrupt::Unsure(until) = self.interrupt
                        && Instant::now() >= until
                    {
                        self.interrupt = Interrupt::Unsent;
                    }
                    call.check()?;
                }
                Err(_) => {
                    self.lost = true;
                    return Ok(());
                }
            }
        }
    }

    /// Whether the recorder's stream ended without a word of how the recorder did, as when the device dropped off ADB.
    pub fn has_lost_stream(&mut self) -> bool {
        self.recorder.has_ended() && !self.recorder.has_exited()
    }

    fn is_over(&mut self) -> bool {
        self.recorder.has_ended() && self.recorder.has_exited()
    }

    /// Fails, to be asked for again, while the recorder may still run without having got its interrupt. The process id may be
    /// another's by now, as after a reboot, which only a lost connection tells of.
    fn send_interrupt(&mut self, call: &Call) -> Outcome<()> {
        let Self { pid, remote, .. } = &*self;
        let command = format!("grep -q {remote} /proc/{pid}/cmdline 2>/dev/null && kill -INT {pid} 2>/dev/null");
        if !self.is_over() {
            let sent = Instant::now();
            match self.device.shell_change(&command, call) {
                Ok(answer) if answer.code == 0 => self.interrupted = Some(Instant::now()),
                Ok(_) => {
                    let ended = call.until(LAST_WORD, POLL, || Ok(self.recorder.has_ended().then_some(())))?;
                    ended.ok_or_else(|| DriverFailure::engine(format!("{}: the recorder took no interrupt and still records", call.label())).retryable())?;
                }
                Err(failure) if failure.delivered => {
                    self.interrupted = Some(sent);
                    self.interrupt = Interrupt::Unsure(Instant::now() + FINISHES);
                    return call.check();
                }
                Err(failure) => return Err(failure),
            }
        }
        self.interrupt = Interrupt::Sent;
        Ok(())
    }

    /// Waits until a recorder whose stream is lost is done with its file.
    fn wait_for_file(&self, call: &Call) -> Outcome<()> {
        let command = format!("! grep -q {} /proc/{}/cmdline 2>/dev/null", self.remote, self.pid);
        let ended = call.until(FINISHES, POLL, || Ok((self.device.shell(&command, call)?.code == 0).then_some(())))?;
        ended.ok_or_else(|| DriverFailure::engine(format!("{}: the recorder is still at its file", call.label())).retryable())
    }

    /// Ends the recording and drops what it recorded.
    pub fn discard(&mut self, call: &Call) {
        let ending = call.cleanup(CLEANUP);
        let _ = self.send_interrupt(&ending);
        let _ = self.recorder.wait_end(&ending);
        self.clean(call);
    }

    /// Ends the recording and removes its file within the caller's remaining deadline.
    pub fn discard_within(&mut self, call: &Call) {
        let _ = self.send_interrupt(call);
        let _ = self.recorder.wait_end(call);
        let _ = self.device.shell(&format!("rm -f {}", self.remote), call);
    }

    fn clean(&self, call: &Call) {
        let _ = self.device.shell(&format!("rm -f {}", self.remote), &call.cleanup(CLEANUP));
    }
}
