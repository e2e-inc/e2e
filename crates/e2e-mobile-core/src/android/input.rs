//! Touches, keys, and text.

use super::adb::Shell;
use super::protocol::{Arguments, Bounds, KeyGoal, Node, Operation, Reader, Refusal, Tree, bits};
use super::tree::{Geometry, alert_button, app_of, clear_of_app, is_covered_at, notifications, prompt_around, shown_beside, shown_nodes};
use super::{AndroidSession, SETTLE_SLICE, confirm};
use crate::call::Call;
use crate::settle::{BOUNDS_GAP, BoundsTracker, GoingOn, Placement, Reach, Seen, covered, in_place, wait_until_in_place};
use crate::types::*;
use crate::typing::{CALLS_KEYBOARD, Kept, REACTED, is_form_of, kept, may_call_keyboard};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

/// A screen where nothing was drawn for this long is not in the middle of a move.
pub(super) const STILL: Duration = Duration::from_millis(100);

/// Frames that look the same say nothing of a move for this long after the picture last changed. `UNSEEN_MS` of `Screen.java`
/// is the same limit.
const UNSEEN: Duration = Duration::from_millis(200);

/// A screen that draws on for longer than any transition has an animation of its own. A dialog takes some 450 ms to come in, and
/// Android tells where it ended up a few frames after the last one, so a wait cut short finds it where it was.
const STOPS_DRAWING: SettleParams = SettleParams { quiet_ms: 64, timeout_ms: 1_000 };

/// After a swipe, React Native's FlatList keeps a JS momentum-capture latch active for ~100-150 ms after visual frames stop
/// (three 20 ms 60 Hz checks + 16 ms JS latch), and native scrollers can still creep sub-pixel. Settling once for 250 ms clears
/// both without adding any wait to steady taps.
const AFTER_SCROLL: SettleParams = SettleParams { quiet_ms: 250, timeout_ms: 1_000 };

/// As long as a list goes on after a fling: Android's scrollers end the fastest one within about two and a half seconds.
const COASTS: Duration = Duration::from_millis(2_500);

/// Since when every look at the screen found it drawing, with the same windows on it and the same views in them. One that
/// draws on for longer than any transition has an animation of its own, and a touch that waited for it to stop would wait as
/// long every time.
#[derive(Debug, Default)]
pub(super) struct Drawing {
    /// Kept by a digest of the windows and their views.
    frames: GoingOn<u64>,
    /// Until when a list that this session set going may coast. What is drawn until then may be that list.
    coasts_until: Option<Instant>,
}

impl Drawing {
    /// As long as any transition takes.
    const LONGEST: Duration = Duration::from_millis(STOPS_DRAWING.timeout_ms as u64);

    /// Takes a finger that this session moved over the screen. A list it flung draws until it rests, for longer than a
    /// transition takes, and creeps at the end: a tap then only stops it. So the time starts over, and the screen draws on by
    /// itself no sooner than a fling ends.
    pub(super) fn flung(&mut self, now: Instant) {
        *self = Self { frames: GoingOn::default(), coasts_until: Some(now + COASTS) };
    }

    /// Takes what a tree shows. A window that came or went may be on its way, and so may a view that came into one: what an
    /// app shows once its spinner is done slides or fades in while the screen draws as before. So the time starts over with
    /// either.
    pub(super) fn note(&mut self, tree: &Tree, now: Instant) {
        let mut shown = DefaultHasher::new();
        for window in &tree.windows {
            window.id.hash(&mut shown);
            window.nodes.iter().for_each(|node| node.view.hash(&mut shown));
        }
        let draws = tree.quiet_ms.is_some_and(|quiet| quiet < STOPS_DRAWING.quiet_ms);
        self.frames.note(draws, shown.finish(), now, Self::LONGEST);
    }

    /// Takes the answer of a wait for the screen that began at `started`: one that saw it still ends the time, and one that
    /// did not watched it draw all the while, however long that was. Nobody watched before it began, so the look before it
    /// has to be as near to its beginning as to any other look.
    pub(super) fn waited(&mut self, still_drawing: bool, started: Instant) {
        let now = Instant::now();
        self.frames.hold(still_drawing, now, Self::LONGEST + now.saturating_duration_since(started));
    }

    fn goes_on(&self, now: Instant) -> bool {
        self.coasts_until.is_none_or(|end| now >= end) && self.frames.lasted(Self::LONGEST, now)
    }

    fn may_coast(&self, now: Instant) -> bool {
        self.coasts_until.is_some_and(|end| now < end)
    }

    fn rested(&mut self) {
        self.coasts_until = None;
    }
}

/// How long an element may be missing before it counts as gone. A window that comes in can drop its elements for a moment, and
/// an answer with time to spare lets the engine look for the element anew.
const GONE: Duration = Duration::from_secs(1);

/// Within the time Android takes two taps for a double tap, and past the 40 ms under which it ignores the second.
pub(super) const DOUBLE_TAP_MS: u32 = 80;

/// What the press and the lift of one of several taps take on top of that, each of which waits for the app to handle it. A Pixel 10a takes
/// 6 to 8 ms, and an app that is busy takes longer.
const TAP_TAKES_MS: u32 = 20;

/// A swipe of just this length is a step through a list, not a fling, unless its caller chose the length.
pub(super) const STEP_MS: u32 = 800;

/// What such a step takes. The finger slows down to a stop, so the list stays where it was dragged. At full speed to the end it
/// coasts on for longer than half a second.
pub(super) const STEP_PACE_MS: u32 = 400;

/// How long a drop target has to notice what is over it.
pub(super) const REST_BEFORE_DROP_MS: u32 = 100;

/// How far past the place of its drop a carried element goes before it comes back to it, in pixels. A list gives a row the
/// place of another only once the row has gone past that one, by as little as a pixel, and a row that stops right on the
/// other has not.
pub(super) const PAST_DROP: f64 = 4.0;

/// How long a field may take to get the focus after a tap on it.
pub(super) const FOCUS: Duration = Duration::from_secs(2);

/// How long a field may take to show the text it was given.
pub(super) const SHOWS: Duration = Duration::from_secs(1);

/// The keys sent in one request, so a cancelled call stops inside a long text.
const KEYS_AT_ONCE: usize = 32;

/// Longest non-secret fill (in bytes) typed via individual keystrokes after `SetText` is refused; longer fills paste
/// cleanly via `KEYCODE_PASTE` (keeping `maxlength` and DOM `input` events intact while avoiding 10-35 s typing delays).
const PASTED_FROM: usize = 2 * KEYS_AT_ONCE;

/// How long an app that redraws may have no focus for.
pub(super) const FOCUS_MOVES: Duration = Duration::from_millis(300);
const KEYBOARD_OPENS: Duration = Duration::from_secs(5);

const KEYBOARD_CLOSES: Duration = Duration::from_secs(2);
/// Android starts the app that asks for a permission first, which a busy device takes seconds for.
const ALERT_APPEARS: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(32);

/// How long System UI drops the touches on a notification that came in over an app, so that one which slides in under a finger
/// is not opened by accident: `touch_acceptance_delay` of its `config.xml`.
const TAKES_TOUCHES: Duration = Duration::from_millis(700);

/// `KeyEvent.KEYCODE_*`.
pub mod keycode {
    pub const HOME: i32 = 3;
    pub const BACK: i32 = 4;
    pub const DPAD_UP: i32 = 19;
    pub const DPAD_DOWN: i32 = 20;
    pub const DPAD_LEFT: i32 = 21;
    pub const DPAD_RIGHT: i32 = 22;
    pub const DPAD_CENTER: i32 = 23;
    pub const VOLUME_UP: i32 = 24;
    pub const VOLUME_DOWN: i32 = 25;
    pub const POWER: i32 = 26;
    pub const A: i32 = 29;
    pub const TAB: i32 = 61;
    pub const ENTER: i32 = 66;
    pub const DEL: i32 = 67;
    pub const MENU: i32 = 82;
    pub const MEDIA_PLAY_PAUSE: i32 = 85;
    pub const MEDIA_STOP: i32 = 86;
    pub const MEDIA_NEXT: i32 = 87;
    pub const MEDIA_PREVIOUS: i32 = 88;
    pub const MEDIA_REWIND: i32 = 89;
    pub const MEDIA_FAST_FORWARD: i32 = 90;
    pub const ESCAPE: i32 = 111;
    pub const FORWARD_DEL: i32 = 112;
    pub const MEDIA_PLAY: i32 = 126;
    pub const MEDIA_PAUSE: i32 = 127;
    pub const SLEEP: i32 = 223;
    pub const WAKEUP: i32 = 224;
}

/// `KeyEvent.META_CTRL_ON | META_CTRL_LEFT_ON`.
pub(super) const CTRL: i32 = 0x1000 | 0x2000;

fn key_code(key: Key) -> i32 {
    match key {
        Key::Enter => keycode::ENTER,
        Key::Backspace => keycode::DEL,
        Key::Delete => keycode::FORWARD_DEL,
        Key::Tab => keycode::TAB,
        Key::Escape => keycode::ESCAPE,
        Key::ArrowUp => keycode::DPAD_UP,
        Key::ArrowDown => keycode::DPAD_DOWN,
        Key::ArrowLeft => keycode::DPAD_LEFT,
        Key::ArrowRight => keycode::DPAD_RIGHT,
    }
}

fn button_code(button: HardwareButton) -> i32 {
    match button {
        HardwareButton::VolumeUp => keycode::VOLUME_UP,
        HardwareButton::VolumeDown => keycode::VOLUME_DOWN,
        HardwareButton::Power => keycode::POWER,
    }
}

fn remote_code(key: RemoteKey) -> i32 {
    match key {
        RemoteKey::Up => keycode::DPAD_UP,
        RemoteKey::Down => keycode::DPAD_DOWN,
        RemoteKey::Left => keycode::DPAD_LEFT,
        RemoteKey::Right => keycode::DPAD_RIGHT,
        RemoteKey::Select => keycode::DPAD_CENTER,
        RemoteKey::Back => keycode::BACK,
        RemoteKey::Menu => keycode::MENU,
        RemoteKey::Home => keycode::HOME,
        RemoteKey::Play => keycode::MEDIA_PLAY,
        RemoteKey::Pause => keycode::MEDIA_PAUSE,
        RemoteKey::PlayPause => keycode::MEDIA_PLAY_PAUSE,
        RemoteKey::Stop => keycode::MEDIA_STOP,
        RemoteKey::Rewind => keycode::MEDIA_REWIND,
        RemoteKey::FastForward => keycode::MEDIA_FAST_FORWARD,
        RemoteKey::Next => keycode::MEDIA_NEXT,
        RemoteKey::Previous => keycode::MEDIA_PREVIOUS,
    }
}

/// Milliseconds of a wait on the device, which never outlasts the call.
pub(super) fn millis(limit: Duration, call: &Call) -> u32 {
    limit.min(call.remaining()).as_millis() as u32
}

/// Whether a target has the focus already.
enum Bound {
    /// It does, and the device took its view. The tree tells what it holds.
    Held(u32, Tree),
    /// It did not on the screen that was read, and when that read began.
    Elsewhere(Instant, Tree),
    /// The focus went on since the screen was read.
    Moved,
}

/// What one read of the screen says of a target.
pub(super) struct Sighting {
    /// Its box and whether a tap there reaches it, when it is there.
    seen: Option<Seen>,
    /// Whether nothing on the screen moved.
    quiet: bool,
    /// Its view, when it is a text field.
    view: Option<u32>,
    /// The pixel a tap goes to when that is not the center of the box.
    beside: Option<Point>,
    tree: Tree,
    /// Which node of a snapshot of that tree it is.
    listed: Option<u32>,
}

impl Sighting {
    /// Whether something takes a touch at `at`, in pixels, that is meant for the target: what the tree says of a tap at its
    /// center, for another point of it.
    fn is_covered_at(&self, at: Point) -> bool {
        self.listed.is_some_and(|node| is_covered_at(&self.tree, node, (at.x as i32, at.y as i32)))
    }
}

/// A screen on which an element is looked for before input goes to it.
pub(super) trait Screen {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree>;

    /// Android takes the text for the field, and the app's own filter or watcher may still drop it or put the old one back.
    /// `took` says whether the field shows what it should by now, returning the text that passed when the view is still up.
    /// The text is in once this runs, so a screen that ends with `unavailable` says nothing against that.
    fn confirm_text(&mut self, view: u32, poll: Duration, unavailable: DriverErrorCode, call: &Call, took: impl Fn(&str) -> bool) -> Outcome<Option<String>> {
        let shows = call.until(SHOWS, poll, || match self.read_tree(call) {
            Ok(tree) => Ok(match shown_in(&tree, view) {
                None => Some(None),
                Some(shown) if took(shown) => Some(Some(shown.to_owned())),
                Some(_) => None,
            }),
            Err(failure) if failure.code == unavailable => Ok(Some(None)),
            Err(failure) => Err(failure),
        })?;
        shows.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the field did not keep the text it was given", call.label()))
                .with_hint("check what the field accepts, and fill it with that")
        })
    }

    /// The measures of the last tree.
    fn geometry(&self) -> Geometry;

    /// Whether nothing on the screen moved when the tree was read.
    fn is_quiet(&self, tree: &Tree) -> bool;

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult>;

    /// When this session last changed something, by whatever way.
    fn changed_at(&mut self) -> &mut Instant;

    /// What the looks at the screen say of how long it has drawn. `None` for a screen that nothing watches.
    fn drawing(&mut self) -> Option<&mut Drawing> {
        None
    }

    /// Adds to a failure what the session knows about it.
    fn explained(&self, failure: DriverFailure) -> DriverFailure {
        failure
    }

    /// Notes that the screen may be about to change, so the next settle and the next aim do not trust how still it was.
    fn changing<T>(&mut self, change: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        let outcome = change(self);
        *self.changed_at() = Instant::now();
        outcome.map_err(|failure| self.explained(failure))
    }

    /// The measures of the display that is on.
    fn current_geometry(&mut self, _call: &Call) -> Outcome<Geometry> {
        Ok(self.geometry())
    }

    /// Converts an untargeted point to pixels.
    fn point_pixels(&mut self, point: Point, call: &Call) -> Outcome<Point> {
        Ok(self.current_geometry(call)?.pixels(point))
    }

    /// Where to act, in pixels: where a tap reaches the target, or the point as given.
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Point> {
        self.aim_for(point, target, 1, call)
    }

    /// The same for `touches` in a row, which all go to that one point.
    fn aim_for(&mut self, point: Point, target: Option<&NodeTarget>, touches: u32, call: &Call) -> Outcome<Point> {
        match target {
            Some(target) => Ok(self.aim_at(target, touches, call)?.0),
            None => self.point_pixels(point, call),
        }
    }

    /// What tells whether an element holds still. A row of a list that this session flung slows down on a steady course, and
    /// a touch that met it on its way would only stop the list. So until a fling has ended no element is met on its way, and
    /// one that creeps is still on its way.
    fn tracker(&mut self, viewport: ViewportSize) -> BoundsTracker {
        let coasts_until = self.drawing().and_then(|drawing| drawing.coasts_until);
        coasts_until.map_or_else(|| BoundsTracker::new(viewport), |end| BoundsTracker::after_fling(viewport, end))
    }

    /// Where a tap reaches the target, in pixels. A control can be listed while it still slides in, so its box has to hold
    /// still first: one read tells on a screen where nothing moves. On any other, boxes that agree are not enough, since a
    /// window that comes in keeps its old ones for a while, and a list that coasts its last pixel takes a tap as a stop. So
    /// the screen has to stop drawing too, unless it is known to draw on by itself. There a text field comes with its view:
    /// one that never stops, or that was read where it turns back, is somewhere else by the time a touch goes out that
    /// something was asked about first. More than one of the `touches` wait for the control to hold still.
    fn aim_at(&mut self, target: &NodeTarget, touches: u32, call: &Call) -> Outcome<(Point, Option<Followed>)> {
        let began = Instant::now();
        let read = self.place_of(target, call)?;
        self.aim_from(read, began, target, touches, call).map(|(at, followed, _)| (at, followed))
    }

    /// The same from a read that `began` just now. Answers with the last screen it read too.
    fn aim_from(&mut self, mut read: Sighting, mut began: Instant, target: &NodeTarget, touches: u32, call: &Call) -> Outcome<(Point, Option<Followed>, Tree)> {
        let viewport = self.geometry().viewport();
        let mut now = Instant::now();
        let may_coast = self.drawing().is_some_and(|drawing| drawing.may_coast(now));
        if read.quiet
            && let Placement::Still(rect) = BoundsTracker::new(viewport).observe(read.seen, now, now, true)
        {
            if !may_coast {
                return Ok((read.beside.unwrap_or_else(|| self.geometry().pixels(rect.center())), None, read.tree));
            }
            if self.wait_still(&AFTER_SCROLL, call)?.settled
                && let Some(drawing) = self.drawing()
            {
                drawing.rested();
            }
            began = Instant::now();
            read = self.place_of(target, call)?;
            now = Instant::now();
            if read.seen.is_some_and(|seen| seen.reach == Reach::Open && in_place(&rect, &seen.rect)) {
                return Ok((read.beside.unwrap_or_else(|| self.geometry().pixels(rect.center())), None, read.tree));
            }
        }
        let mut missing: Option<Instant> = read.seen.is_none().then(Instant::now);
        // The read that found the screen in motion is the first of the two that tell whether the element is.
        let mut first = self.tracker(viewport).for_touches(touches);
        first.observe(read.seen, began, now, false);
        call.wait(BOUNDS_GAP.saturating_sub(now.elapsed()))?;
        let mut tracker = Some(first);
        loop {
            let held = wait_until_in_place(tracker.take().unwrap_or_else(|| self.tracker(viewport).for_touches(touches)), call, || {
                read = self.place_of(target, call)?;
                if read.seen.is_some() {
                    missing = None;
                } else if missing.get_or_insert_with(Instant::now).elapsed() >= GONE {
                    return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label())));
                }
                Ok(read.seen)
            })?;
            let center = self.geometry().pixels(held.rect.center());
            // One that is met on its way is touched ahead of where it was read: at its center, or at the clear point that was
            // read beside what is over its center, moved as it has moved since.
            let moved = |(beside, seen): (Point, Seen)| {
                let by = self.geometry().pixels(Point { x: held.rect.x - seen.rect.x, y: held.rect.y - seen.rect.y });
                Point { x: beside.x + by.x, y: beside.y + by.y }
            };
            let ahead = read.beside.zip(read.seen).map_or(center, moved);
            // The read tells only of the point as read that nothing is over it. Where something is ahead, it is read again.
            if held.moves && read.is_covered_at(ahead) {
                tracker = Some(self.tracker(viewport).after_cover_ahead());
                continue;
            }
            // The device taps a field that it finds by its view where the box of the field is by then. So it is told how far
            // from the center of the box the point is: the center may be the one part of the field that something is over.
            let followed = |at: Point| read.view.map(|view| Followed { view, off: Point { x: at.x - center.x, y: at.y - center.y } });
            // One that never stops is gone from there by the time the screen was watched.
            if held.moves {
                return Ok((ahead, followed(ahead), read.tree));
            }
            if self.drawing().is_some_and(|drawing| drawing.goes_on(Instant::now())) {
                let at = read.beside.unwrap_or(center);
                return Ok((at, followed(at), read.tree));
            }
            let may_coast = self.drawing().is_some_and(|drawing| drawing.may_coast(Instant::now()));
            let wait = if may_coast { &AFTER_SCROLL } else { &STOPS_DRAWING };
            if self.wait_still(wait, call)?.settled
                && may_coast
                && let Some(drawing) = self.drawing()
            {
                drawing.rested();
            }
            let now = self.place_of(target, call)?;
            if now.seen.is_some_and(|seen| seen.reach == Reach::Open && in_place(&held.rect, &seen.rect)) {
                return Ok((now.beside.unwrap_or_else(|| self.geometry().pixels(held.rect.center())), None, now.tree));
            }
        }
    }

    /// What a read of the screen says of the target.
    fn place_of(&mut self, target: &NodeTarget, call: &Call) -> Outcome<Sighting> {
        let tree = self.read_tree(call)?;
        Ok(self.place_in(target, tree))
    }

    fn place_in(&mut self, target: &NodeTarget, tree: Tree) -> Sighting {
        let quiet = self.is_quiet(&tree);
        if let Some(drawing) = self.drawing() {
            drawing.note(&tree, Instant::now());
        }
        let (nodes, beside) = shown_beside(&tree, &self.geometry());
        let found = target.find(&nodes, app_of(&tree.windows));
        let view = found.filter(|node| node.editable == Some(true)).and_then(|node| node.view_id);
        let listed = found.map(|node| node.index);
        let place = found.and_then(|found| nodes.iter().position(|node| std::ptr::eq(node, found)));
        let beside = place.and_then(|place| beside[place]).map(|(x, y)| Point { x: f64::from(x), y: f64::from(y) });
        // Whether a touch stays on one that moves is reckoned from where the touch goes.
        let at = beside.map(|beside| self.geometry().units(beside));
        let seen = place.map(|place| Seen { at, ..Seen::of(target, &nodes, place) });
        Sighting { seen, quiet, view, beside, tree, listed }
    }

    /// Waits for an alert, and answers where the button is that `action` means. The next alert can take the place of this one
    /// with the same buttons, and nobody asked for an answer to that.
    fn aim_at_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<Point> {
        let found = call.until(ALERT_APPEARS, POLL, || {
            let tree = self.read_tree(call)?;
            let nodes = shown_nodes(&tree, &self.geometry());
            Ok(alert_button(&nodes, action).map(|button| (NodeTarget::of(button), prompt_around(&tree, button.index))))
        })?;
        let (button, prompt) = found.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: no alert is up", call.label()))
                .with_hint("a dialog an app draws itself is not an alert: tap its button")
        })?;
        loop {
            let at = self.aim_at(&button, 1, call)?.0;
            let now = self.place_of(&button, call)?;
            let around = now.listed.and_then(|listed| prompt_around(&now.tree, listed));
            if around.is_none() || around != prompt {
                return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the alert changed before it was answered", call.label()))
                    .with_hint("check what the alert on the screen asks, then answer it"));
            }
            // The button may have moved or been covered since it was aimed at, and is then aimed at anew.
            let is_on_it = now.seen.is_some_and(|seen| seen.reach == Reach::Open && seen.rect.contains(self.geometry().units(at)));
            if is_on_it && !now.is_covered_at(at) {
                return Ok(at);
            }
        }
    }
}

/// A text field that the device finds by its view at the moment its tap goes out.
pub(super) struct Followed {
    view: u32,
    /// How far from the center of its box the tap goes, in pixels.
    off: Point,
}

/// What `Operation::Focus` takes, for a device and for apksim alike: both ask the same server.
pub(super) fn focus_arguments(at: Point, followed: Option<Followed>, params: &FillParams, call: &Call) -> Arguments {
    let app = params.target.as_ref().and_then(|target| target.bundle_id.as_deref()).unwrap_or_default();
    // The device finds a field on a screen that draws on by its view, at the moment its tap goes out.
    let (view, off) = followed.map_or((0, Point::default()), |field| (field.view as i32, field.off));
    Arguments::default().float(at.x).float(at.y).count(millis(FOCUS, call)).flag(params.sensitive).int(view).float(off.x).float(off.y).text(app)
}

/// Refuses a multi-tap up front when the remaining call budget cannot fit every tap, so no partial count goes out.
pub(super) fn check_multi_tap_budget(count: u32, call: &Call) -> Outcome<()> {
    let needs = Duration::from_millis(u64::from(count) * u64::from(DOUBLE_TAP_MS + TAP_TAKES_MS));
    // A call that is over by now has no time for any count.
    call.check()?;
    call.require_budget(needs, format!("{count} taps can take")).map(drop)
}

/// The notifications on the screen, and when the session first saw each. Android does not say when one came in, and it came
/// in no later than that.
#[derive(Default)]
pub(super) struct Notifications(Vec<(u32, Bounds, Instant)>);

impl Notifications {
    /// Takes what a tree shows. A notification that was there before keeps its time.
    pub(super) fn see(&mut self, tree: &Tree, now: Instant) {
        let before = std::mem::take(&mut self.0);
        let since = |view: u32| before.iter().find(|(seen, ..)| *seen == view).map_or(now, |(.., since)| *since);
        self.0 = notifications(tree).map(|(view, bounds)| (view, bounds, since(view))).collect();
    }

    /// How much longer a touch at a point, in pixels, may be dropped.
    fn drops_for(&self, at: Point, now: Instant) -> Option<Duration> {
        let holds = |bounds: &Bounds| (bounds.left..bounds.right).contains(&(at.x as i32)) && (bounds.top..bounds.bottom).contains(&(at.y as i32));
        let (.., since) = self.0.iter().find(|(_, bounds, _)| holds(bounds))?;
        Some(TAKES_TOUCHES.saturating_sub(now.saturating_duration_since(*since))).filter(|left| !left.is_zero())
    }
}

/// The view of the target, if it is a field that has the focus and nothing else looks the same.
fn focused_target(target: &NodeTarget, nodes: &[RawNode], app: Option<&str>) -> Option<u32> {
    let is_only = nodes.iter().filter(|node| target.is_like(node, app)).count() == 1;
    target.find(nodes, app).filter(|field| is_only && field.focused && field.enabled && field.editable == Some(true))?.view_id
}

/// The field behind a view, unless it hides its text.
pub(super) fn plain_field(tree: &Tree, view: u32) -> Option<&Node> {
    let mut nodes = tree.windows.iter().flat_map(|window| &window.nodes);
    nodes.find(|node| node.view == view && node.has(bits::EDITABLE) && !node.has(bits::PASSWORD))
}

/// What the field behind a view shows; a hint is nothing. `None` when it is gone, hides its text now, or leaves it to its children.
fn shown_in(tree: &Tree, view: u32) -> Option<&str> {
    let nodes = tree.windows.iter().find_map(|window| window.nodes.iter().position(|node| node.view == view).map(|at| &window.nodes[at..]))?;
    let (field, others) = nodes.split_first()?;
    let shown = field.text.as_deref().filter(|_| !field.has(bits::HINT_SHOWING)).unwrap_or_default();
    let is_told_by_children = shown.is_empty() && others.iter().take_while(|node| node.depth > field.depth).any(|node| node.text.is_some());
    (field.has(bits::EDITABLE) && !field.has(bits::PASSWORD) && !is_told_by_children).then_some(shown)
}

/// What has the focus. A keyboard comes for nothing else.
fn in_focus(tree: &Tree) -> impl Iterator<Item = &Node> {
    tree.windows.iter().flat_map(|window| &window.nodes).filter(|node| node.has(bits::FOCUSED))
}

/// Whether a field that held `old` took the text, in whatever form the app gives it. One that is full keeps its start.
pub(super) fn took(shown: &str, old: &str, text: &str) -> bool {
    // A line break at the end may have sent the text off.
    let expected = text.trim_end_matches('\n');
    if shown.is_empty() {
        return expected.len() < text.len() || expected.trim().is_empty();
    }
    if expected.is_empty() {
        // A masked field such as currency can render "$0.00" when cleared; only unchanged text means clear was ignored.
        return !old.is_empty() && shown != old;
    }
    match kept(shown, old, expected) {
        Kept::Whole | Kept::Unsure | Kept::Start(_) => true,
        Kept::Old => {
            (is_form_of(shown, expected) && matches!(kept(shown, "", expected), Kept::Whole | Kept::Unsure)) || is_formatted_extension(shown, expected)
        }
        Kept::Part => false,
    }
}

/// Whether `shown` is a longer formatted rendering of `expected` (numeric padding like `"5.00"` or `"5,00 €"` for `"5"`,
/// or a leading `+` country code like `"+1 (555) 123-4567"` for `"5551234567"`), rather than unrelated old text that
/// merely contains `expected` as a substring or subsequence.
fn is_formatted_extension(shown: &str, expected: &str) -> bool {
    if let (Some(a), Some(b)) = (canonical_decimal(shown), canonical_decimal(expected))
        && a == b
    {
        return true;
    }
    let digits = |text: &str| -> String { text.chars().filter(char::is_ascii_digit).collect() };
    if shown.trim_start().starts_with('+') && !shown.chars().any(char::is_alphabetic) && !expected.chars().any(char::is_alphabetic) {
        let (shown_digits, expected_digits) = (digits(shown), digits(expected));
        if expected_digits.len() >= 4
            && shown_digits.len() > expected_digits.len()
            && shown_digits.len() - expected_digits.len() <= 3
            && shown_digits.ends_with(&expected_digits)
        {
            return true;
        }
    }
    false
}

/// Normalizes a formatted decimal (such as `"$5.00"`, `"5,00 €"`, `"-005.0"`, or `"1,000.00"`) into `(negative, int, frac)`
/// using exact digit comparison so large integers never collide under `f64` rounding.
fn canonical_decimal(text: &str) -> Option<(bool, String, String)> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch.is_whitespace() || matches!(ch, '.' | ',' | '-' | '+' | '$' | '\u{20ac}' | '\u{a3}' | '\u{a5}' | '\u{2212}'))
    {
        return None;
    }
    let negative = trimmed.contains(['-', '\u{2212}']);
    let body: String = trimmed.chars().filter(|ch| ch.is_ascii_digit() || matches!(ch, '.' | ',')).collect();
    if body.is_empty() || !body.chars().any(|ch| ch.is_ascii_digit()) {
        return None;
    }
    let sep_pos = body.rfind(['.', ',']).filter(|&pos| {
        let sep = body.as_bytes()[pos] as char;
        let count = body.chars().filter(|&ch| ch == sep).count();
        let tail = body.len() - pos - 1;
        // A lone `.` (including 3-place decimals like `"5.000"`) or a lone `,` without 3 trailing digits is a decimal point;
        // comma grouping like `"1,000"` stays an integer so `"1"` does not match `"1,000"`.
        count == 1 && (sep == '.' || tail != 3 || body.contains('.'))
    });
    let (raw_int, raw_frac) = match sep_pos {
        Some(pos) => (&body[..pos], &body[pos + 1..]),
        None => (body.as_str(), ""),
    };
    let int_digits: String = raw_int.chars().filter(char::is_ascii_digit).collect();
    let frac_digits: String = raw_frac.chars().filter(char::is_ascii_digit).collect();
    let int_part = int_digits.trim_start_matches('0');
    let frac_part = frac_digits.trim_end_matches('0');
    let is_zero = int_part.is_empty() && frac_part.is_empty();
    Some((negative && !is_zero, if int_part.is_empty() { "0".into() } else { int_part.into() }, frac_part.into()))
}

/// Whether a tree from before the tap that gave a field its focus tells enough of what the field held. An app may clear or
/// reformat a field as it gets the focus. That decides only whether a text that shows in another form was taken or refused:
/// any digits pass for a form of a number, and what the field held may itself be a form of the text.
fn tells_without_focus(tree: &Tree, view: u32, text: &str) -> bool {
    let held = plain_field(tree, view).and_then(|_| shown_in(tree, view));
    text.contains(char::is_alphabetic) && held.is_some_and(|held| held.is_empty() || !took(held, "", text))
}

impl Screen for AndroidSession {
    fn read_tree(&mut self, call: &Call) -> Outcome<Tree> {
        let tree = self.agent.tree(call)?;
        self.measure(tree.display);
        self.notifications.see(&tree, Instant::now());
        Ok(tree)
    }

    fn geometry(&self) -> Geometry {
        self.geometry
    }

    fn is_quiet(&self, tree: &Tree) -> bool {
        let since_change = self.changed_at.elapsed();
        let lasted = |ms: Option<u32>| ms.map(|ms| Duration::from_millis(ms.into()));
        let drew_nothing = since_change >= STILL && lasted(tree.quiet_ms).is_some_and(|quiet| quiet >= STILL);
        // A picture as old as the last change says that what it leads to did not show yet.
        drew_nothing || lasted(tree.unseen_ms).is_some_and(|unseen| unseen >= UNSEEN && unseen < since_change)
    }

    fn wait_still(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.wait_still_counted(params, call).map(|(result, _, _)| result)
    }

    fn changed_at(&mut self) -> &mut Instant {
        &mut self.changed_at
    }

    fn drawing(&mut self) -> Option<&mut Drawing> {
        Some(&mut self.drawing)
    }

    /// It is read again when another display may have come on.
    fn current_geometry(&mut self, call: &Call) -> Outcome<Geometry> {
        if self.display_switched {
            self.read_tree(call)?;
        }
        Ok(self.geometry)
    }

    /// An app can turn the screen without a snapshot in between, so the point is held against the display as it is now.
    fn point_pixels(&mut self, point: Point, call: &Call) -> Outcome<Point> {
        self.refresh_display(call)?;
        self.need_on_screen(point, call)?;
        Ok(self.geometry.pixels(point))
    }
}

impl AndroidSession {
    /// Waits for frames to settle and also returns the frame count and elapsed time for callers that distinguish an
    /// immediate zero-frame quiet window from a real settled animation.
    pub(super) fn wait_still_counted(&mut self, params: &SettleParams, call: &Call) -> Outcome<(SettleResult, u32, Duration)> {
        let started = Instant::now();
        let limit = Duration::from_millis(params.timeout_ms.into());
        let mut first = true;
        let mut frames = 0u32;
        loop {
            let left = limit.saturating_sub(started.elapsed()).min(call.remaining());
            let idle = self.changed_at.elapsed().as_millis().min(i32::MAX as u128) as u32;
            let arguments = Arguments::default().count(params.quiet_ms).count(left.min(SETTLE_SLICE).as_millis() as u32).count(idle);
            // Only the first slice starts to look anew.
            let arguments = arguments.flag(first);
            first = false;
            let answer = self.agent.request(Operation::Settle, &arguments, call)?;
            let step = Reader::new(&answer).settled()?;
            frames = frames.saturating_add(step.frames);
            let elapsed = started.elapsed();
            if step.settled || elapsed >= limit {
                let result = SettleResult { settled: step.settled };
                self.drawing.waited(!result.settled, started);
                return Ok((result, frames, elapsed));
            }
            call.check()?;
        }
    }
}

/// What `Operation::Drag` takes, for a device and for apksim alike: both ask the same server.
pub(super) fn drag_arguments(from: Point, to: Point, [hold, duration, rest]: [u32; 3], slows: bool, past: f64) -> Arguments {
    Arguments::default().float(from.x).float(from.y).float(to.x).float(to.y).count(hold).count(duration).count(rest).flag(slows).float(past)
}

impl AndroidSession {
    fn touch(&mut self, at: Point, count: u32, interval_ms: u32, hold_ms: u32, call: &Call) -> Outcome<()> {
        let limit = millis(Duration::MAX, call);
        let arguments = Arguments::default().float(at.x).float(at.y).count(count).count(interval_ms).count(hold_ms).count(limit);
        self.agent.request(Operation::Touch, &arguments, call).map(drop)
    }

    /// A tap on a notification waits until System UI takes it, and aims again, since the notification leaves by itself.
    fn aim_past_notification(&mut self, point: Point, target: Option<&NodeTarget>, touches: u32, call: &Call) -> Outcome<Point> {
        let mut at = self.aim_for(point, target, touches, call)?;
        if let Some(left) = self.notifications.drops_for(at, Instant::now()) {
            call.wait(left)?;
            at = self.aim_for(point, target, touches, call)?;
        }
        Ok(at)
    }

    pub(super) fn tap_at(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let at = self.aim_past_notification(params.point, params.target.as_ref(), 1, call)?;
        self.touch(at, 1, 0, 0, call)
    }

    pub(super) fn tap_times(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let at = self.aim_past_notification(params.point, params.target.as_ref(), params.count, call)?;
        check_multi_tap_budget(params.count, call)?;
        self.touch(at, params.count, DOUBLE_TAP_MS, 0, call)
    }

    pub(super) fn press_at(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.touch(at, 1, 0, params.duration_ms, call)
    }

    pub(super) fn hover_at(&mut self, point: Point, call: &Call) -> Outcome<()> {
        let at = self.point_pixels(point, call)?;
        self.agent.request(Operation::Hover, &Arguments::default().float(at.x).float(at.y), call).map(drop)
    }

    fn refresh_display(&mut self, call: &Call) -> Outcome<()> {
        // The device may have turned or changed density since the last tree, and the strip then starts at another height.
        let display = self.agent.request(Operation::Display, &Arguments::default(), call)?;
        self.measure(Reader::new(&display).display()?);
        Ok(())
    }

    /// Refuses a point outside the display as it was last measured.
    fn need_on_screen(&self, point: Point, call: &Call) -> Outcome<()> {
        let ViewportSize { width, height } = self.geometry.viewport();
        let is_unmeasured = width <= 0.0 || height <= 0.0;
        if is_unmeasured || (0.0..=width + 0.5).contains(&point.x) && (0.0..=height + 0.5).contains(&point.y) {
            return Ok(());
        }
        let (x, y, width, height) = (point.x.round(), point.y.round(), width.round(), height.round());
        Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: point ({x}, {y}) is outside the {width}x{height} screen", call.label())))
    }

    fn move_finger(&mut self, from: Point, to: Point, [hold, duration, rest]: [u32; 3], slows: bool, past: f64, call: &Call) -> Outcome<()> {
        let from_units = self.geometry.units(from);
        self.need_on_screen(from_units, call)?;
        self.need_on_screen(to, call)?;
        if let Some(top) = self.geometry.gesture_top().filter(|top| from_units.y >= *top) {
            return Err(DriverFailure::new(
                DriverErrorCode::ElementNotActionable,
                format!("{}: it starts in the strip at the bottom of the screen where Android takes a drag for Home or Recents", call.label()),
            )
            .with_hint(format!("start it above y = {}, or go to the home screen with context.home()", top.floor())));
        }
        let to = self.geometry.pixels(to);
        self.agent.request(Operation::Drag, &drag_arguments(from, to, [hold, duration, rest], slows, past), call).map(drop)
    }

    pub(super) fn swipe_between(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        self.refresh_display(call)?;
        let from = self.geometry.pixels(params.from);
        let is_step = params.duration_ms == STEP_MS;
        let duration = if is_step { STEP_PACE_MS } else { params.duration_ms };
        self.move_finger(from, params.to, [0, duration, 0], is_step, 0.0, call)
    }

    pub(super) fn drag_between(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = match params.target.as_ref() {
            Some(target) => self.aim(params.from, Some(target), call)?,
            None => {
                self.refresh_display(call)?;
                self.geometry.pixels(params.from)
            }
        };
        self.move_finger(from, params.to, [params.hold_ms, params.duration_ms, REST_BEFORE_DROP_MS], false, PAST_DROP, call)
    }

    pub(super) fn fill_field(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let (at, followed, before) = match &params.target {
            Some(target) => {
                let (began, tree) = match self.bind_focused(target, params.sensitive, call)? {
                    Bound::Held(view, tree) => return self.replace_text(params, view, Some(tree), call).map_err(DriverFailure::delivered),
                    Bound::Elsewhere(began, tree) => (began, tree),
                    Bound::Moved => (Instant::now(), self.read_tree(call)?),
                };
                let read = self.place_in(target, tree);
                let (at, followed, tree) = self.aim_from(read, began, target, 1, call)?;
                (at, followed, Some(tree))
            }
            None => (self.aim(params.point, None, call)?, None, None),
        };
        let answer = self.agent.request(Operation::Focus, &focus_arguments(at, followed, params, call), call)?;
        let focused = Reader::new(&answer).int().map(|view| view as u32);
        // The tap that gave the field its focus may already have gone out.
        let focused = focused.map(|view| {
            let reusable = !params.sensitive && params.key_delay_ms.is_none();
            (view, before.filter(|tree| reusable && tells_without_focus(tree, view, &params.text)))
        });
        focused.and_then(|(view, before)| self.replace_text(params, view, before, call)).map_err(DriverFailure::delivered)
    }

    /// Binds the target, if it has the focus already. It then takes the text without a tap, which something over it, such
    /// as the keyboard, may be in the way of. What the app itself has over it has to go first, as for a tap: one that a tap
    /// reaches beside what lies over its center is clear here too. Of several that look the same, none is known to be the target.
    fn bind_focused(&mut self, target: &NodeTarget, sensitive: bool, call: &Call) -> Outcome<Bound> {
        let mut is_covered = false;
        let found = call.until(Duration::MAX, POLL, || {
            let began = Instant::now();
            let tree = self.read_tree(call)?;
            let Some(view) = focused_target(target, &shown_nodes(&tree, &self.geometry), app_of(&tree.windows)) else {
                return Ok(Some((Bound::Elsewhere(began, tree), None)));
            };
            let clear = clear_of_app(&tree, view).map(|(x, y)| Point { x: f64::from(x), y: f64::from(y) });
            is_covered = clear.is_none();
            Ok(clear.map(|at| (Bound::Held(view, tree), Some((view, at)))))
        });
        let found = found.map_err(|failure| if is_covered && failure.code == DriverErrorCode::Timeout { covered(call) } else { failure })?;
        let Some((bound, clear)) = found else { return Ok(Bound::Moved) };
        let Some((view, at)) = clear else { return Ok(bound) };
        let arguments = Arguments::default().int(view as i32).float(at.x).float(at.y).flag(sensitive);
        match self.agent.attempt(Operation::Bind, &arguments, call)? {
            Ok(_) => Ok(bound),
            Err((Refusal::NoField, _)) => Ok(Bound::Moved),
            Err((_, failure)) => Err(failure),
        }
    }

    /// `view` is the field that the device gave the focus, or found it in. An app can move the focus on by itself: the device
    /// sets no other field, and no other tells whether the text is in. `seen` is a screen that tells what it holds now.
    fn replace_text(&mut self, params: &FillParams, view: u32, seen: Option<Tree>, call: &Call) -> Outcome<()> {
        let whole = if params.key_delay_ms.is_none() { params.text.as_str() } else { "" };
        // A secret is bound to its field by the device, and what it shows is never read.
        let before = if params.sensitive || params.key_delay_ms.is_some() { None } else { seen.or_else(|| self.read_tree(call).ok()) };
        let before = before.as_ref().and_then(|tree| plain_field(tree, view)).map(|field| field.text.as_deref().filter(|_| !field.has(bits::HINT_SHOWING)));
        let is_set = match self.agent.attempt(Operation::SetText, &Arguments::default().flag(params.sensitive).text(whole), call)? {
            Ok(_) => true,
            // Some fields take only what a keyboard sends. The keys that empty one go to whatever has the focus, so a secret stops.
            Err((Refusal::TextRefused, _)) if !params.sensitive => {
                self.agent.key(keycode::A, CTRL, KeyGoal::FilledApp, call)?;
                self.agent.key(keycode::DEL, 0, KeyGoal::FilledApp, call)?;
                false
            }
            Err((_, failure)) => return Err(failure),
        };
        let is_long = params.text.len() > PASTED_FROM;
        if !is_set && params.key_delay_ms.is_none() && (is_long || params.text.contains(['\n', '\t'])) {
            // Enter may send a form or a message off, Tab leaves the field, and long prose fills are 40x faster via paste.
            self.paste(&params.text, KeyGoal::FilledApp, call)?;
        } else if !is_set || params.key_delay_ms.is_some() {
            let goal = if params.sensitive { KeyGoal::SecretField } else { KeyGoal::FilledApp };
            self.keys(&params.text, goal, params.key_delay_ms, call)?;
        }
        before.map_or(Ok(()), |old| {
            self.confirm_text(view, POLL, DriverErrorCode::EngineFailure, call, |shown| took(shown, old.unwrap_or_default(), &params.text)).map(drop)
        })
    }

    pub(super) fn type_into_focus(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        if params.sensitive {
            return Err(DriverFailure::unsupported(format!(
                "{}: a secret goes only into a field that is named, and never to whatever has the focus",
                call.label()
            ))
            .with_hint("fill the field instead of typing into it"));
        }
        if params.text.is_empty() {
            return Ok(());
        }
        self.need_focus(call)?;
        self.keys(&params.text, KeyGoal::Focus, params.key_delay_ms, call)
    }

    /// Refuses to type when nothing would take the keys, which Android drops without a word. A field that hides from
    /// accessibility shows by its keyboard alone.
    fn need_focus(&mut self, call: &Call) -> Outcome<()> {
        let takes_keys = call.until(FOCUS_MOVES, POLL, || {
            let focused = |node: &Node| node.has(bits::FOCUSED) && node.has(bits::EDITABLE);
            let is_ready = self.keyboard_shown(call)? || self.read_tree(call)?.windows.iter().flat_map(|window| &window.nodes).any(focused);
            Ok(is_ready.then_some(()))
        })?;
        takes_keys.ok_or_else(|| {
            DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field has the focus", call.label()))
                .with_hint("tap the field first, or fill it")
        })
    }

    /// Types with keys, and pastes what no key types (including literal `\t`, which would otherwise move focus to the next field).
    /// A paste goes over the clipboard, which a secret must not.
    fn keys(&mut self, text: &str, goal: KeyGoal, delay_ms: Option<u32>, call: &Call) -> Outcome<()> {
        send_paced(tab_split_runs(text, key_run_size(text, delay_ms)), delay_ms, call, |_, run| self.type_or_paste(run, goal, call))
    }

    fn type_or_paste(&mut self, text: &str, goal: KeyGoal, call: &Call) -> Outcome<()> {
        if text.contains('\t') {
            if goal == KeyGoal::SecretField {
                return Err(DriverFailure::invalid_argument(format!(
                    "{}: no key types some characters of this secret, and a secret is never put on the clipboard",
                    call.label()
                ))
                .with_hint("fill the field instead of typing into it"));
            }
            return self.agent.request(Operation::Paste, &Arguments::default().int(goal as i32).text(text), call).map(drop);
        }
        match self.agent.attempt(Operation::Type, &Arguments::default().int(goal as i32).text(text), call)? {
            Ok(_) => Ok(()),
            Err((Refusal::Unspellable, _)) if goal == KeyGoal::SecretField => Err(DriverFailure::invalid_argument(format!(
                "{}: no key types some characters of this secret, and a secret is never put on the clipboard",
                call.label()
            ))
            .with_hint("fill the field instead of typing into it")),
            Err((Refusal::Unspellable, _)) => self.paste(text, goal, call),
            Err((_, failure)) => Err(failure),
        }
    }

    fn paste(&mut self, text: &str, goal: KeyGoal, call: &Call) -> Outcome<()> {
        self.agent.request(Operation::Paste, &Arguments::default().int(goal as i32).text(text), call).map(drop)
    }

    /// Enter also presses a button that has the focus, as on a TV, and an app may listen for it with no field on the screen.
    pub(super) fn press(&mut self, key: Key, call: &Call) -> Outcome<()> {
        if key == Key::Backspace {
            self.need_focus(call)?;
        }
        self.agent.key(key_code(key), 0, KeyGoal::Focus, call)
    }

    pub(super) fn press_hardware(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        if self.is_tv() {
            return Err(DriverFailure::unsupported(format!("{}: a TV has no hardware buttons; press its remote's", call.label())));
        }
        self.agent.key(button_code(button), 0, KeyGoal::Focus, call)
    }

    pub(super) fn press_on_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        if !self.is_tv() {
            return Err(DriverFailure::unsupported(format!("{}: the device is not an Android TV", call.label())));
        }
        self.agent.key(remote_code(key), 0, KeyGoal::Focus, call)
    }

    fn keyboard_shown(&mut self, call: &Call) -> Outcome<bool> {
        let answer = self.agent.request(Operation::Keyboard, &Arguments::default(), call)?;
        Reader::new(&answer).flag()
    }

    /// Asks whether an app asked for the keyboard, which takes some hundred milliseconds from there to show a window. So would a
    /// whole dump, which also asks the app and its keyboard. Android 12 and later leave those out of a critical one.
    fn ask_for_request(&self, call: &Call) -> Outcome<Shell> {
        self.device.start("dumpsys input_method --dump-priority CRITICAL | grep -m 1 -o 'mInputShown=true'", call)
    }

    /// Goes back once, which closes the keyboard and nothing else while it is up. If an autocomplete suggestion popup
    /// consumed the first Back and `dumpsys input_method` confirms the IME is still shown, sends one more Back.
    pub(super) fn close_keyboard(&mut self, call: &Call) -> Outcome<()> {
        if !self.keyboard_shown(call)? && !self.keyboard_comes(call)? {
            return Ok(());
        }
        self.agent.key(keycode::BACK, 0, KeyGoal::Focus, call)?;
        if call.until(KEYBOARD_CLOSES, POLL, || Ok((!self.keyboard_shown(call)?).then_some(()))).map_err(DriverFailure::delivered)?.is_some() {
            return Ok(());
        }
        let still_up =
            self.ask_for_request(call).and_then(|mut asked| Ok(asked.wait_end(call)?.text().contains("mInputShown=true"))).map_err(DriverFailure::delivered)?;
        if still_up {
            self.agent.key(keycode::BACK, 0, KeyGoal::Focus, call).map_err(DriverFailure::delivered)?;
            let missing = DriverFailure::engine(format!("{}: the keyboard is still up", call.label())).delivered();
            return confirm(call, KEYBOARD_CLOSES, POLL, missing, || Ok(!self.keyboard_shown(call)?)).map_err(DriverFailure::delivered);
        }
        Err(DriverFailure::engine(format!("{}: the keyboard is still up", call.label())).delivered())
    }

    /// Waits for a keyboard that is on its way in, and answers whether it came. The last action may lead to a field that takes
    /// the focus by itself, which says nothing of a keyboard until it has it. React Native gives it the focus as it lists it.
    /// After that, a field asked for the keyboard.
    fn keyboard_comes(&mut self, call: &Call) -> Outcome<bool> {
        let was_dismissed = self.dismissed_at == Some(self.changed_at);
        // An app may have gone on to a field by itself since the last dismissal.
        if was_dismissed && in_focus(&self.read_tree(call)?).next().is_none() {
            return Ok(false);
        }
        let acted = (!was_dismissed && self.typed_at != Some(self.changed_at)).then_some(self.changed_at);
        let came = call.until(Duration::MAX, POLL, || {
            if self.keyboard_shown(call)? {
                return Ok(Some(true));
            }
            let Some(since) = acted.map(|acted| acted.elapsed()).filter(|since| *since < CALLS_KEYBOARD) else { return Ok(Some(false)) };
            if since < REACTED {
                return Ok(None);
            }
            let tree = self.read_tree(call)?;
            let waiting = in_focus(&tree).any(|node| node.has(bits::EDITABLE) && node.has(bits::VISIBLE) && node.has(bits::ENABLED));
            let reacted = tree.unseen_ms.is_some_and(|ms| Duration::from_millis(ms.into()) <= since);
            Ok((!may_call_keyboard(since, reacted, self.is_quiet(&tree), waiting)).then_some(false))
        })?;
        if came == Some(true) {
            return Ok(true);
        }
        // Check `dumpsys input_method` once after the poll loop so late autofocus requests on pushed screens are seen
        // without double-running `dumpsys` on slower devices.
        let requested = self.ask_for_request(call)?.wait_end(call)?.text().contains("mInputShown=true");
        Ok(requested && call.until(KEYBOARD_OPENS, POLL, || Ok(self.keyboard_shown(call)?.then_some(())))?.is_some())
    }

    pub(super) fn answer_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let at = self.aim_at_alert(action, call)?;
        self.touch(at, 1, 0, 0, call)
    }
}

/// How many characters go out in one request.
pub(super) fn key_run_size(text: &str, delay_ms: Option<u32>) -> usize {
    match delay_ms {
        Some(_) => 1,
        None if text.is_ascii() => KEYS_AT_ONCE,
        None => usize::MAX,
    }
}

pub(super) fn send_paced<I: IntoIterator>(items: I, delay_ms: Option<u32>, call: &Call, mut send: impl FnMut(usize, I::Item) -> Outcome<()>) -> Outcome<()> {
    for (at, item) in items.into_iter().enumerate() {
        if let Some(delay) = delay_ms.filter(|_| at > 0) {
            call.wait(Duration::from_millis(delay.into())).map_err(DriverFailure::delivered)?;
        }
        send(at, item).map_err(|failure| if at > 0 { failure.delivered() } else { failure })?;
    }
    Ok(())
}

/// Splits a text into runs of `size` characters.
pub(super) fn runs(text: &str, size: usize) -> impl Iterator<Item = &str> {
    let mut rest = text;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let end = rest.char_indices().nth(size).map_or(rest.len(), |(at, _)| at);
        let (run, left) = rest.split_at(end);
        rest = left;
        Some(run)
    })
}

/// Splits `text` into runs without mixing literal `\t` characters into key-typed runs, so `\t` is pasted into the
/// current field instead of sending `KEYCODE_TAB` and moving focus to another field.
fn tab_split_runs(text: &str, size: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(tab) = rest.find('\t') {
            if tab > 0 {
                out.extend(runs(&rest[..tab], size));
            }
            out.push("\t");
            rest = &rest[tab + 1..];
        } else {
            out.extend(runs(rest, size));
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_is_split_between_characters_and_loses_none() {
        assert_eq!(runs("zażółć", 2).collect::<Vec<_>>(), ["za", "żó", "łć"]);
        assert_eq!(runs("héllo 👋", usize::MAX).collect::<Vec<_>>(), ["héllo 👋"]);
        assert_eq!(runs("", 1).count(), 0);
    }

    /// From `android.view.KeyEvent`, whose codes never change.
    #[test]
    fn keys_have_the_codes_android_gives_them() {
        assert_eq!([Key::Enter, Key::Backspace, Key::Delete, Key::Tab, Key::Escape].map(key_code), [66, 67, 112, 61, 111]);
        assert_eq!([Key::ArrowUp, Key::ArrowDown, Key::ArrowLeft, Key::ArrowRight].map(key_code), [19, 20, 21, 22]);
        assert_eq!([HardwareButton::VolumeUp, HardwareButton::VolumeDown, HardwareButton::Power].map(button_code), [24, 25, 26]);
        let remote = [RemoteKey::Select, RemoteKey::Back, RemoteKey::Menu, RemoteKey::Home, RemoteKey::Play, RemoteKey::Pause, RemoteKey::PlayPause];
        assert_eq!(remote.map(remote_code), [23, 4, 82, 3, 126, 127, 85]);
        let media = [RemoteKey::Stop, RemoteKey::Rewind, RemoteKey::FastForward, RemoteKey::Next, RemoteKey::Previous];
        assert_eq!(media.map(remote_code), [86, 89, 90, 87, 88]);
    }

    #[test]
    fn a_touch_on_a_notification_is_held_off_for_as_long_as_android_drops_it() {
        use super::super::protocol::{Display, Window};
        let row = |view: u32| Node {
            view,
            bits: bits::VISIBLE | bits::ENABLED | bits::CLICKABLE,
            bounds: Bounds { left: 40, top: 120, right: 1040, bottom: 420 },
            resource_id: Some("com.android.systemui:id/expandableNotificationRow".into()),
            ..Node::default()
        };
        let whole = Bounds { left: 0, top: 0, right: 1080, bottom: 2400 };
        let shows = |row: Node| Tree {
            display: Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0, gesture_strip: 0 },
            quiet_ms: None,
            unseen_ms: None,
            windows: vec![Window { id: 2, kind: 3, active: false, layer: 2, bounds: whole, touchable: row.bounds, title: None, nodes: vec![row] }],
        };
        let (on_it, under_it) = (Point { x: 540.0, y: 270.0 }, Point { x: 540.0, y: 900.0 });
        let came_in = Instant::now();
        let after = |ms: u64| came_in + Duration::from_millis(ms);
        let mut seen = Notifications::default();
        seen.see(&shows(row(7)), came_in);
        assert_eq!(seen.drops_for(on_it, after(100)), Some(Duration::from_millis(600)));
        assert_eq!(seen.drops_for(under_it, after(100)), None, "the app takes its touches all along");
        seen.see(&shows(row(7)), after(400));
        assert_eq!(seen.drops_for(on_it, after(700)), None, "it keeps the time it was first seen at");
        seen.see(&shows(row(8)), after(5000));
        assert_eq!(seen.drops_for(on_it, after(5100)), Some(Duration::from_millis(600)), "the next one starts anew");
    }

    #[test]
    fn keeping_old_text_only_passes_when_it_is_a_form_of_what_was_requested() {
        assert!(!took("123", "123", ""), "clearing a field that kept its old text must fail");
        assert!(took("$0.00", "$12.50", ""), "clearing a masked currency field that resets to $0.00 passes");
        assert!(!took("123", "123", "999"), "reverting a numeric fill to old digits must fail");
        assert!(took("123-456", "123-456", "123456"), "keeping the same formatted value still passes");
        assert!(took("5.00", "5.00", "5"), "refilling a field already showing a longer formatted value passes");
        assert!(took("5.000", "5.000", "5"), "refilling a three-decimal padded value passes");
        assert!(!took("1,000", "1,000", "1"), "comma thousands grouping must not match a bare integer");
        assert!(took("5,00 \u{20ac}", "5,00 \u{20ac}", "5"), "refilling a European comma-decimal currency value passes");
        assert!(took("+1 (555) 123-4567", "+1 (555) 123-4567", "5551234567"), "refilling a formatted phone number passes");
        assert!(!took("+1 (555) 123-4567", "+1 (555) 123-4567", "abc5551234567"), "rejecting letters prefixed to phone digits must fail");
        assert!(!took("10000000000000000", "10000000000000000", "10000000000000001"), "distinct large integers must not collide under float rounding");
        assert!(!took("12345", "12345", "234"), "reverting to old text that contains the new text as a substring must fail");
        assert!(!took("Annabelle", "Annabelle", "Anna"), "reverting to a longer old word must fail");
        assert!(!took("hello world", "hello world", "world"), "reverting to an old phrase must fail");
        assert_eq!(tab_split_runs("a\tb", 24), vec!["a", "\t", "b"]);
        assert_eq!(tab_split_runs("\t\t", 24), vec!["\t", "\t"]);
    }
}
