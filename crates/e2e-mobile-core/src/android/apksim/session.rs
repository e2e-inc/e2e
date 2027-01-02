//! One open instance. It opens with no app in it, and each engine runs one app, so an app that starts replaces the last one.

use super::cli::{App, Engine};
use super::instance::{Instance, Report};
use super::secrets::{Ime, Secrets};
use super::server::Server;
use super::socket::Control;
use super::tree::{self, Frames, Views};
use crate::android::input::{Drawing, STILL, Screen};
use crate::android::protocol::{Arguments, Display, Operation, Reader, Tree};
use crate::android::tree::{Geometry, snapshot};
use crate::android::{CLEANUP, confirm};
use crate::call::{Call, CancelToken};
use crate::driver::MobileSession;
use crate::frames::{FrameTracker, PixelOrder, Pixels, Thumbnail};
use crate::types::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// The screen of an instance before an app runs in it.
pub(super) const DISPLAY: Display = Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0, gesture_strip: 0 };

const POLL: Duration = Duration::from_millis(8);

/// How long an engine may take to end once its app is gone. It writes the crash report in that time.
const ENDS: Duration = Duration::from_secs(1);

/// How long an app may take to follow a turn of the display, which starts its activity anew.
const TURNS: Duration = Duration::from_secs(1);
const TURNED: Duration = Duration::from_secs(5);

/// A caret draws a frame each time it comes or goes, which is every 500 ms.
const BLINK: Duration = Duration::from_millis(400);

/// A screen that still draws after this long is compared by its pictures, of which a caret or a spinner changes little.
const DRAWS_ON: Duration = Duration::from_millis(600);

const WATCH_ACTIVE: Duration = Duration::from_millis(16);
const WATCH_IDLE: Duration = Duration::from_millis(50);
const WATCH_MAX_BACKOFF: Duration = Duration::from_secs(2);
const WATCH_BACKOFF: Duration = Duration::from_secs(2);
const WATCH_CALL: Duration = Duration::from_millis(50);
const WATCH_MISSING_LIMIT: u32 = 3;

/// Polls `layers` in the background while an engine this session started is running, so quiet time is measured from when the
/// last frame actually drew instead of when the next action first looked.
pub(super) struct FrameWatcher {
    stop: Arc<AtomicBool>,
    cancel: CancelToken,
    state: Arc<Mutex<Option<(u64, Frames, Instant)>>>,
    thread: Option<JoinHandle<()>>,
}

impl FrameWatcher {
    pub fn start(control: Control, initial: Option<(Frames, Instant)>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = CancelToken::default();
        let state = Arc::new(Mutex::new(initial.map(|(frames, since)| (0, frames, since))));
        let (stop_flag, token, shared) = (stop.clone(), cancel.clone(), state.clone());
        let thread = std::thread::Builder::new()
            .name("e2e-apksim-frames".into())
            .spawn(move || {
                let mut backoff = WATCH_IDLE;
                let mut missing = 0u32;
                while !stop_flag.load(Ordering::Acquire) {
                    let poll = Call::new("layers", WATCH_CALL, token.clone());
                    let sleep = match control.try_read_sequenced("layers", &poll) {
                        Some(Ok((bytes, seq))) => match Frames::read(&bytes, &poll) {
                            Ok(frames) => {
                                backoff = WATCH_IDLE;
                                missing = 0;
                                let now = Instant::now();
                                let (latest, since) = update_frames(&shared, seq, frames, now);
                                if latest.pending || since.elapsed() < WATCH_BACKOFF { WATCH_ACTIVE } else { WATCH_IDLE }
                            }
                            Err(_) => {
                                let wait = backoff;
                                backoff = (backoff * 2).min(WATCH_MAX_BACKOFF);
                                wait
                            }
                        },
                        Some(Err(failure)) if failure.code == DriverErrorCode::AppNotOpen => {
                            missing += 1;
                            if missing >= WATCH_MISSING_LIMIT {
                                break;
                            }
                            let wait = backoff;
                            backoff = (backoff * 2).min(WATCH_MAX_BACKOFF);
                            wait
                        }
                        Some(Err(_)) => {
                            missing = 0;
                            let wait = backoff;
                            backoff = (backoff * 2).min(WATCH_MAX_BACKOFF);
                            wait
                        }
                        None => WATCH_ACTIVE,
                    };
                    if stop_flag.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::park_timeout(sleep);
                }
            })
            .ok();
        Self { stop, cancel, state, thread }
    }

    pub fn observe(&self, seq: u64, frames: Frames, now: Instant) -> (Frames, Instant) {
        update_frames(&self.state, seq, frames, now)
    }

    pub fn latest(&self) -> Option<(bool, Instant)> {
        self.state.lock().unwrap_or_else(|error| error.into_inner()).as_ref().map(|(_, frames, since)| (frames.pending, *since))
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        self.cancel.cancel();
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}

impl Drop for FrameWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

fn update_frames(state: &Mutex<Option<(u64, Frames, Instant)>>, seq: u64, frames: Frames, now: Instant) -> (Frames, Instant) {
    let mut guard = state.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((last_seq, accepted, since)) = &*guard
        && seq < *last_seq
    {
        return (accepted.clone(), *since);
    }
    let since = match &*guard {
        Some((_, seen, since)) if *seen == frames && !frames.pending => *since,
        _ => now,
    };
    *guard = Some((seq, frames.clone(), since));
    (frames, since)
}

const SHAKES: usize = 6;
const SHAKE_FORCE: f64 = 30.0;
const SHAKE_STEP: Duration = Duration::from_millis(50);

pub struct ApksimSession {
    pub(super) instance: Instance,
    pub(super) control: Control,
    /// The app this session started. Another one can run without it.
    pub(super) engine: Option<Engine>,
    /// This driver's server in that app, which reads the screen for it. An app that somebody else started has none.
    pub(super) server: Option<Server>,
    /// The app the server is installed for, and the activity that app starts with, if it has one.
    pub(super) hosted: Option<(String, Option<String>)>,
    /// Apps read by the last `install`, reused once by `host` so install + open runs `list` once.
    pub(super) listed: Option<Vec<App>>,
    /// The crash report there was before it started.
    pub(super) last_report: Report,
    coordinates: AndroidCoordinates,
    pub(super) geometry: Geometry,
    /// When this session last changed something, by whatever way.
    pub(super) changed_at: Instant,
    /// The frames drawn so far, and since when there are no more.
    pub(super) frames: Option<(Frames, Instant)>,
    pub(super) watcher: Option<FrameWatcher>,
    pub(super) drawing: Drawing,
    pub(super) secrets: Secrets,
    pub(super) app_names: HashMap<String, Option<String>>,
    /// Settings of the device, which an engine forgets when it ends.
    appearance: Option<Appearance>,
    location: Option<LocationParams>,
    orientation: Option<Orientation>,
    pub(super) locale: Option<String>,
    pub(super) launched_locale: Option<String>,
    pub(super) launched_arguments: Option<(String, Vec<String>)>,
    pub(super) pending_locale_relaunch: bool,
}

impl ApksimSession {
    pub fn open(instance: Instance, coordinates: AndroidCoordinates, call: &Call) -> Outcome<Self> {
        let control = instance.control();
        let mut session = Self {
            last_report: instance.last_report(),
            instance,
            control,
            engine: None,
            server: None,
            hosted: None,
            listed: None,
            coordinates,
            geometry: Geometry::new(DISPLAY, coordinates),
            changed_at: Instant::now(),
            frames: None,
            watcher: None,
            drawing: Drawing::default(),
            secrets: Secrets::default(),
            app_names: HashMap::new(),
            appearance: None,
            location: None,
            orientation: None,
            locale: None,
            launched_locale: None,
            launched_arguments: None,
            pending_locale_relaunch: false,
        };
        if session.control.answers(call)? {
            session.look(call)?;
        }
        Ok(session)
    }

    /// Waits a moment for an engine this session started to end, and returns its exit code when it did. The server and the
    /// socket lose a crashed app at once, and its engine writes the report after that, so this waits never longer than `call`
    /// has.
    pub(super) fn wait_ended(&self, call: &Call) -> Option<Option<i32>> {
        let engine = self.engine.as_ref()?;
        let waiting = call.capped(ENDS);
        while !engine.has_ended() && waiting.wait(POLL).is_ok() {}
        engine.exit_code()
    }

    /// Says why the app is gone when it crashed or hit an ANR, and where to read on.
    fn told(&self, failure: DriverFailure, call: &Call) -> DriverFailure {
        if failure.code != DriverErrorCode::AppNotOpen {
            return failure;
        }
        let Some(code) = self.wait_ended(call) else { return failure };
        if self.instance.last_report() != self.last_report {
            let reason = self.instance.crash_reason().map(|reason| format!(": {reason}")).unwrap_or_default();
            let message = format!("{}; it crashed{reason}", failure.message);
            return DriverFailure { message, ..failure }
                .with_hint(format!("the report is {}, and can have what was typed in it", self.instance.crash_report().display()));
        }
        match code {
            Some(3) => DriverFailure { message: format!("{}; the app stopped responding (ANR)", failure.message), ..failure },
            Some(1) => DriverFailure { message: format!("{}; it crashed (exit 1)", failure.message), ..failure },
            _ => failure,
        }
    }

    pub fn measures(&self) -> (CoordinateUnit, f64) {
        (self.geometry.unit(), self.geometry.scale())
    }

    /// Reads the screen as it is. What comes back still has the text of every password in it.
    pub(super) fn look(&mut self, call: &Call) -> Outcome<Views> {
        // Finish any timed-out server gesture before sampling `layers` so drain time does not count as quiet time.
        self.finish_server(call)?;
        let started = Instant::now();
        let (mut views, quiet_ms) = loop {
            let (frames, since) = self.watch(call)?;
            let quiet_ms = if frames.pending { 0 } else { since.max(self.changed_at).elapsed().min(Duration::from_millis(u32::MAX as u64)).as_millis() as u32 };
            let views = match &mut self.server {
                Some(server) => tree::seen(server.tree(call)?),
                None => tree::read(&self.control.read("dump-views", call)?, call)?,
            };
            // Between two activities there is no window, and in a turn the views are where they were before it.
            let is_between = views.turning || views.tree.windows.is_empty();
            if !is_between || started.elapsed() >= TURNS {
                break (views, quiet_ms);
            }
            call.wait(POLL)?;
        };
        if views.tree.windows.len() > 1 {
            tree::cover(&mut views.tree, &tree::listed(&self.control.read("windows", call)?, call)?);
        }
        self.geometry = Geometry::new(views.tree.display, self.coordinates);
        if self.server.is_some() {
            views.tree.quiet_ms = Some(quiet_ms);
            self.secrets.know(&views);
        } else if !views.fields.is_empty() {
            let ime = self.ime(call)?;
            self.secrets.look(&views, ime, Instant::now());
        } else {
            // Every field is gone, and the next one of the same name can be another.
            self.secrets = Secrets::default();
        }
        Ok(views)
    }

    pub(super) fn ime(&self, call: &Call) -> Outcome<Ime> {
        Ime::read(&self.control.read("input ime", call)?, call)
    }

    /// The frames drawn so far, and since when there are no more.
    fn watch(&mut self, call: &Call) -> Outcome<(&Frames, Instant)> {
        let (bytes, seq) = self.control.read_sequenced("layers", call)?;
        let frames = Frames::read(&bytes, call)?;
        let now = Instant::now();
        let (frames, since) = match &self.watcher {
            Some(watcher) => watcher.observe(seq, frames, now),
            None => {
                let since = match &self.frames {
                    Some((seen, since)) if *seen == frames && !frames.pending => *since,
                    _ => now,
                };
                (frames, since)
            }
        };
        let (frames, since) = self.frames.insert((frames, since));
        Ok((frames, *since))
    }

    /// Reads a screen again that changed under the read, as `AndroidSession::steady_tree` does: a view that went away while
    /// its parent still counted it, or a window that is on its way in or out. An app whose views always count wrong shows the
    /// same gaps again. The engine's own views come in one piece, and what they leave out stays out.
    fn mended(&mut self, mut views: Views, call: &Call) -> Outcome<Views> {
        use crate::android::tree::{Gap, gaps};
        let began = Instant::now();
        let mut before = Vec::new();
        while self.server.is_some() {
            let now = gaps(&views.tree);
            let is_the_apps_own = now == before && !now.iter().any(|gap| matches!(gap, Gap::Window(_)));
            if now.is_empty() || is_the_apps_own || began.elapsed() >= crate::android::TEARS {
                break;
            }
            before = now;
            call.wait(crate::android::FRAME)?;
            views = self.look(call)?;
            self.secrets.hide(&mut views);
        }
        Ok(views)
    }

    fn picture(&self, call: &Call) -> Outcome<Vec<u8>> {
        const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
        let image = self.control.read("screenshot", call)?;
        if image.starts_with(SIGNATURE) { Ok(image) } else { Err(DriverFailure::engine(format!("{}: the apksim engine sent no picture", call.label()))) }
    }

    /// Gives a new engine what the last one was told.
    pub(super) fn restore_settings(&mut self, call: &Call) -> Outcome<()> {
        if let Some(appearance) = self.appearance {
            self.send_appearance(appearance, call)?;
        }
        if let Some(location) = self.location {
            self.send_location(location, call)?;
        }
        let default = Geometry::new(DISPLAY, self.coordinates);
        match self.orientation {
            Some(orientation) if orientation != default.orientation() => self.send_orientation(orientation, default, call),
            _ => Ok(()),
        }
    }

    fn send_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.control.act(if appearance == Appearance::Dark { "night yes" } else { "night no" }, call).map(drop)
    }

    fn send_location(&mut self, LocationParams { latitude, longitude }: LocationParams, call: &Call) -> Outcome<()> {
        self.control.act("location enable", call)?;
        self.control.act(&format!("location set {latitude} {longitude}"), call).map(drop).map_err(DriverFailure::delivered)
    }

    fn send_orientation(&mut self, orientation: Orientation, geometry: Geometry, call: &Call) -> Outcome<()> {
        let rotation = geometry.rotation_for(orientation);
        self.control.act(&format!("rotate {}", rotation * 90), call).map(drop)
    }

    fn turn(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.orientation = Some(orientation);
        if !self.control.listens() {
            return Ok(());
        }
        let (turns, had_window) = match self.look(call) {
            Ok(views) => (self.geometry.orientation() != orientation, !views.tree.windows.is_empty()),
            Err(failure) if failure.code == DriverErrorCode::AppNotOpen && !self.control.listens() => return Ok(()),
            Err(failure) => return Err(failure),
        };
        let geometry = self.geometry;
        self.send_orientation(orientation, geometry, call)?;
        let missing = DriverFailure::engine(format!("{}: the app did not follow the display", call.label()));
        confirm(call, TURNED, POLL, missing, || {
            let views = self.look(call)?;
            Ok(!views.turning && (!had_window || !views.tree.windows.is_empty()) && self.geometry.orientation() == orientation)
        })?;
        if turns {
            // The display reports its new rotation before the app finishes laying out its views for the new size.
            self.changed_at = Instant::now();
            let capped = call.capped(Duration::from_secs(1));
            match self.settled(&SettleParams { quiet_ms: 100, timeout_ms: 1000 }, &capped) {
                Ok(_) => call.check().map_err(DriverFailure::delivered)?,
                Err(failure) if failure.code == DriverErrorCode::Timeout && !call.remaining().is_zero() => {
                    call.check().map_err(DriverFailure::delivered)?;
                }
                Err(failure) => return Err(failure.delivered()),
            }
        }
        Ok(())
    }

    fn settled(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        // Wait for any timed-out in-app gesture to finish before counting quiet frames.
        self.finish_server(call)?;
        let started = Instant::now();
        let (quiet, limit) = (Duration::from_millis(params.quiet_ms.into()), Duration::from_millis(params.timeout_ms.into()));
        let (seen, mut calm) = self.watch(call)?;
        let mut seen = seen.clone();
        let (mut frames, mut drawn_at, mut views) = (0, None::<Instant>, None);
        let mut pictures = FrameTracker::new(quiet);
        loop {
            let now = Instant::now();
            let done = |this: &mut Self, settled, still_drawing| {
                let result = SettleResult { settled, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames };
                if this.server.is_some() {
                    this.drawing.waited(still_drawing, started);
                }
                Ok(result)
            };
            if !seen.pending && now.saturating_duration_since(calm.max(self.changed_at)) >= quiet {
                return done(self, true, false);
            }
            if started.elapsed() >= limit {
                return done(self, false, true);
            }
            if started.elapsed() >= DRAWS_ON && drawn_at.is_some_and(|at| now - at < BLINK) {
                let picture = self.picture(call)?;
                let taken = Instant::now();
                if pictures.observe(thumbnail(&picture, call)?, now, taken) {
                    return done(self, true, true);
                }
            }
            call.wait(POLL.min(limit.saturating_sub(started.elapsed())))?;
            let (latest, _) = self.watch(call)?;
            if *latest == seen {
                continue;
            }
            let now = Instant::now();
            let drawn = latest.since(&seen);
            frames += drawn.unwrap_or(1) as u32;
            seen = latest.clone();
            // Only a wait longer than a blink has to tell a caret from a change.
            let shows = if quiet >= BLINK { Some(self.read_tree(call)?) } else { None };
            let blinks = drawn == Some(1) && drawn_at.is_some_and(|at| now - at >= BLINK) && shows.is_some() && shows == views;
            if !blinks {
                calm = now;
            }
            (drawn_at, views) = (Some(now), shows);
        }
    }

    fn capture(&mut self, call: &Call) -> Outcome<ScreenshotResult> {
        let data = self.picture(call)?;
        let strange = || DriverFailure::engine(format!("{}: the apksim engine sent a picture that cannot be read", call.label()));
        let size = |at: usize| data.get(at..at + 4).map(|bytes| u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])).ok_or_else(strange);
        let (width, height, scale) = (size(16)?, size(20)?, self.geometry.scale());
        Ok(ScreenshotResult { data, width, height, scale })
    }

    fn require_server(&mut self, call: &Call) -> Outcome<&mut Server> {
        if let Some(server) = &mut self.server {
            return Ok(server);
        }
        if self.control.listens() {
            return Err(DriverFailure::unsupported(format!("{}: clipboard requires an app opened by this session", call.label()))
                .with_hint("relaunch the app with `app.open({ restart: true })`"));
        }
        Err(DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: no app runs in the apksim instance", call.label())).with_hint("open the app first"))
    }

    fn shake_device(&mut self, call: &Call) -> Outcome<()> {
        let reply = self.control.read_text("sensor get accelerometer", call)?;
        let Some(rest) = reply.trim().strip_prefix("accelerometer=").and_then(|rest| {
            let coords: Vec<&str> = rest.split(',').map(str::trim).collect();
            (coords.len() == 3 && coords.iter().all(|part| part.parse::<f64>().is_ok_and(f64::is_finite))).then(|| coords.join(" "))
        }) else {
            return Err(DriverFailure::engine(format!("{}: the apksim engine reported no accelerometer reading", call.label())));
        };
        let mut shaken = Ok(());
        let mut sent = false;
        for step in 0..SHAKES {
            let force = if step.is_multiple_of(2) { SHAKE_FORCE } else { -SHAKE_FORCE };
            match self.control.act(&format!("sensor set accelerometer {force} {force} {force}"), call) {
                Ok(_) => {
                    sent = true;
                    if let Err(failure) = call.wait(SHAKE_STEP) {
                        shaken = Err(failure.delivered());
                        break;
                    }
                }
                Err(failure) => {
                    sent |= failure.delivered;
                    shaken = Err(if sent { failure.delivered() } else { failure });
                    break;
                }
            }
        }
        if !sent {
            return shaken;
        }
        let restored = self.control.act(&format!("sensor set accelerometer {rest}"), &call.cleanup(CLEANUP)).map(drop);
        shaken.and(restored).map_err(DriverFailure::delivered)
    }

    fn change_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        if let Some(tag) = locale
            && (tag.is_empty() || !tag.split('-').all(|part| !part.is_empty() && part.chars().all(|char| char.is_ascii_alphanumeric())))
        {
            return Err(DriverFailure::invalid_argument(format!("{}: \"{tag}\" is no valid locale tag", call.label()))
                .with_hint("pass a BCP 47 tag such as `fr-FR` or `zh-Hans-CN`"));
        }
        let previous = std::mem::replace(&mut self.locale, locale.map(str::to_owned));
        Ok(LocaleChange { previous })
    }
}

/// The pixels of a PNG as RGBA, and its width and height.
fn pixels(image: &[u8], call: &Call) -> Outcome<(Vec<u8>, usize, usize)> {
    let strange = |error: png::DecodingError| DriverFailure::engine(format!("{}: the apksim engine sent a picture that cannot be read: {error}", call.label()));
    let mut decoder = png::Decoder::new(std::io::Cursor::new(image));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().map_err(strange)?;
    let mut data = vec![0; reader.output_buffer_size().unwrap_or_default()];
    let info = reader.next_frame(&mut data).map_err(strange)?;
    if info.color_type != png::ColorType::Rgba {
        return Err(DriverFailure::engine(format!("{}: the apksim engine sent a picture with no colors", call.label())));
    }
    Ok((data, info.width as usize, info.height as usize))
}

fn thumbnail(image: &[u8], call: &Call) -> Outcome<Thumbnail> {
    let (data, width, height) = pixels(image, call)?;
    Thumbnail::from_pixels(Pixels { data: &data, width, height, stride: width * 4, order: PixelOrder::Rgba })
}

impl Screen for ApksimSession {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree> {
        let mut views = self.look(call)?;
        self.secrets.hide(&mut views);
        Ok(views.tree)
    }

    fn geometry(&self) -> Geometry {
        self.geometry
    }

    fn is_quiet(&self, _: &Tree) -> bool {
        let latest = self.watcher.as_ref().and_then(FrameWatcher::latest).or_else(|| self.frames.as_ref().map(|(frames, since)| (frames.pending, *since)));
        latest.is_some_and(|(pending, since)| !pending && since.max(self.changed_at).elapsed() >= STILL)
    }

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.settled(params, call)
    }

    fn changed_at(&mut self) -> &mut Instant {
        &mut self.changed_at
    }

    fn drawing(&mut self) -> Option<&mut Drawing> {
        Some(&mut self.drawing)
    }

    /// Nothing hands this the call of the action that failed, so its wait for a crashed engine is a whole one.
    fn explained(&self, failure: DriverFailure) -> DriverFailure {
        self.told(failure, &Call::new("", ENDS, crate::call::CancelToken::default()))
    }
}

impl MobileSession for ApksimSession {
    /// Ends an app this session started, which nobody else would. One it found running stays.
    fn close(&mut self, call: &Call) -> Outcome<()> {
        self.watcher = None;
        if let Some(engine) = self.engine.take() {
            engine.stop(&self.instance, self.server.take(), call);
        }
        Ok(())
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        self.changing(|session| session.launch_app(params, call))
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.stop_app(bundle_id, call))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        self.changing(|session| session.install(params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        self.changing(|session| session.remove_app(bundle_id, call))
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        self.installed_apps(call)
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.changing(|session| session.clear_data(bundle_id, call))
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        self.front(call)
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let mut views = self.look(call).map_err(|failure| self.told(failure, call))?;
        self.drawing.note(&views.tree, Instant::now());
        self.secrets.hide(&mut views);
        let mut views = self.mended(views, call).map_err(|failure| self.told(failure, call))?;
        let capture_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut answer = snapshot(&views.tree, &self.geometry, params, &self.app_names, capture_ms);
        answer.warnings.append(&mut views.warnings);
        Ok(answer)
    }

    /// Nothing is drawn for a status bar, so none has to be made the same.
    fn screenshot(&mut self, _params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        self.capture(call).map_err(|failure| self.told(failure, call))
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.settled(params, call).map_err(|failure| self.told(failure, call))
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_at(params, call))
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.tap_times(params, call))
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_at(params, call))
    }

    fn hover(&mut self, point: Point, call: &Call) -> Outcome<()> {
        self.changing(|session| session.hover_at(point, call))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let outcome = self.changing(|session| session.swipe_between(params, call));
        self.drawing.flung(Instant::now());
        outcome
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let outcome = self.changing(|session| session.drag_between(params, call));
        self.drawing.flung(Instant::now());
        outcome
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.fill_field(params, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.type_into_focus(params, call))
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_user_key(params.key, call))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.close_keyboard(call))
    }

    fn back(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.go_back(call))
    }

    /// The engine takes the key and stays where it is: it has no launcher to go to.
    fn home(&mut self, call: &Call) -> Outcome<()> {
        Err(DriverFailure::unsupported(format!("{}: apksim has no home screen", call.label())).with_hint("close the app, or use an emulator"))
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        self.changing(|session| session.press_hardware(button, call))
    }

    fn shake(&mut self, call: &Call) -> Outcome<()> {
        self.changing(|session| session.shake_device(call))
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        self.changing(|session| session.answer_alert(action, call))
    }

    /// An app has every permission it asks for from its start.
    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        self.instance.require_app(&params.bundle_id, call)?;
        if params.state == PermissionState::Grant {
            return Ok(());
        }
        Err(DriverFailure::unsupported(format!("{}: apksim grants every permission, and takes none back", call.label())).with_hint("use an emulator"))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        params.validate(call.label())?;
        self.location = Some(*params);
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.send_location(*params, call))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        self.location = None;
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.control.act("location disable", call).map(drop))
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        self.appearance = Some(appearance);
        if !self.control.listens() {
            return Ok(());
        }
        self.changing(|session| session.send_appearance(appearance, call))
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.changing(|session| session.turn(orientation, call))
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        self.changing(|session| session.change_locale(locale, call))
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        let answer = self.require_server(call)?.request(Operation::ReadClipboard, &Arguments::default(), call).map_err(|failure| self.told(failure, call))?;
        Ok(Reader::new(&answer).text()?.unwrap_or_default())
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        self.require_server(call)?
            .request(Operation::WriteClipboard, &Arguments::default().text(text), call)
            .map_err(|failure| self.told(failure, call))
            .map(drop)
    }
}

impl Drop for ApksimSession {
    fn drop(&mut self) {
        let _ = self.close(&Call::new("closeSession", CLEANUP, crate::call::CancelToken::default()));
    }
}
