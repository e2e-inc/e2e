//! The frames between the driver and its server on the device. `android-server/java/dev/e2e/android/Core.java` is the other
//! side, and both ends ship in one build, so the format carries no version.

use crate::types::{DriverErrorCode, DriverFailure, Outcome};

/// What the server is asked to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Operation {
    Hello = 1,
    Tree = 2,
    Touch = 3,
    Drag = 4,
    Hover = 5,
    Key = 6,
    Type = 7,
    Focus = 8,
    SetText = 9,
    Paste = 10,
    Shot = 11,
    Settle = 12,
    ReadClipboard = 13,
    WriteClipboard = 14,
    LockState = 15,
    ReadLocale = 16,
    WriteLocale = 17,
    Foreground = 18,
    App = 19,
    Apps = 20,
    Permissions = 21,
    Keyboard = 22,
    NewestApp = 23,
    Bind = 24,
    HasCrashed = 25,
    Display = 26,
    /// Ends a `Touch` or a `Drag` that is still going on.
    Stop = 27,
    CaretToEnd = 28,
}

impl Operation {
    /// Whether it changes the device or the app, so that it must not be sent twice.
    pub(super) fn changes(self) -> bool {
        use Operation::*;
        match self {
            Hello | Tree | Shot | Settle | ReadClipboard | LockState | ReadLocale | Foreground | App | Apps | Permissions | Keyboard | NewestApp | Bind
            | HasCrashed | Display | Stop => false,
            Touch | Drag | Hover | Key | Type | Focus | SetText | CaretToEnd | Paste | WriteClipboard | WriteLocale => true,
        }
    }
}

/// The status of a refusal, when it is one the driver acts on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Failed,
    NotInstalled,
    NoField,
    TextRefused,
    Unspellable,
    Locked,
}

impl Refusal {
    fn from_status(status: u8) -> Self {
        match status {
            2 => Self::NotInstalled,
            3 => Self::NoField,
            4 => Self::TextRefused,
            5 => Self::Unspellable,
            6 => Self::Locked,
            _ => Self::Failed,
        }
    }

    fn code(self) -> DriverErrorCode {
        match self {
            Self::NotInstalled => DriverErrorCode::AppNotInstalled,
            Self::NoField | Self::TextRefused => DriverErrorCode::ElementNotActionable,
            Self::Failed | Self::Unspellable | Self::Locked => DriverErrorCode::EngineFailure,
        }
    }

    pub fn failure(self, message: String) -> DriverFailure {
        let failure = DriverFailure::new(self.code(), message);
        match self {
            Self::Locked => failure.with_hint("unlock the device by hand, or set its screen lock to Swipe"),
            _ => failure,
        }
    }
}

/// What keys may go to. The device checks it right before they go out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyGoal {
    /// Whatever has the focus.
    Focus = 0,
    /// The app of the field that is filled.
    FilledApp = 1,
    /// The field a secret is for.
    SecretField = 2,
}

/// The arguments of a request, in network byte order.
#[derive(Default)]
pub struct Arguments(Vec<u8>);

impl Arguments {
    pub fn int(mut self, value: i32) -> Self {
        self.0.extend_from_slice(&value.to_be_bytes());
        self
    }

    /// Milliseconds, or a count, capped where Java's `int` ends.
    pub fn count(self, value: u32) -> Self {
        self.int(i32::try_from(value).unwrap_or(i32::MAX))
    }

    pub fn float(mut self, value: f64) -> Self {
        self.0.extend_from_slice(&(value as f32).to_be_bytes());
        self
    }

    pub fn flag(mut self, value: bool) -> Self {
        self.0.push(value.into());
        self
    }

    /// Text runs to the end of the request, so it comes last.
    pub fn text(mut self, value: &str) -> Self {
        self.0.extend_from_slice(value.as_bytes());
        self
    }
}

/// Length, id, operation, arguments. The length counts what follows it.
pub fn request(id: u32, operation: Operation, arguments: &Arguments) -> Vec<u8> {
    let mut frame = Vec::with_capacity(9 + arguments.0.len());
    frame.extend_from_slice(&(arguments.0.len() as u32 + 5).to_be_bytes());
    frame.extend_from_slice(&id.to_be_bytes());
    frame.push(operation as u8);
    frame.extend_from_slice(&arguments.0);
    frame
}

#[derive(Debug, PartialEq, Eq)]
pub struct Reply {
    pub id: u32,
    /// Input reached the device, whether or not the operation succeeded.
    pub delivered: bool,
    pub outcome: Result<Vec<u8>, (Refusal, String)>,
}

impl Reply {
    pub(super) fn into_outcome(self, label: &str) -> Result<Vec<u8>, (Refusal, DriverFailure)> {
        self.outcome.map_err(|(refusal, message)| {
            let failure = refusal.failure(format!("{label}: {message}"));
            (refusal, if self.delivered { failure.delivered() } else { failure })
        })
    }
}

pub(super) fn take_reply(inbox: &mut Vec<u8>, id: u32) -> Outcome<Option<Reply>> {
    while let Some(reply) = reply(inbox)? {
        if reply.id == id {
            return Ok(Some(reply));
        }
    }
    Ok(None)
}

/// Larger than any uncompressed screen is as a PNG.
const MOST_REPLY: usize = 256 << 20;

/// Length, id, status, and whether input went out.
const HEAD: usize = 10;

/// Takes the first whole reply out of `inbox`. Its answer keeps the memory it arrived in, since a screenshot is megabytes.
pub fn reply(inbox: &mut Vec<u8>) -> Outcome<Option<Reply>> {
    let Some(length) = inbox.first_chunk::<4>() else { return Ok(None) };
    let length = u32::from_be_bytes(*length) as usize;
    if !(HEAD - 4..=MOST_REPLY).contains(&length) {
        return Err(DriverFailure::engine(format!("the server on the device sent a frame of {length} bytes")));
    }
    let whole = 4 + length;
    if inbox.len() < whole {
        inbox.reserve_exact(whole - inbox.len());
        return Ok(None);
    }
    let rest = inbox.split_off(whole);
    let mut answer = std::mem::replace(inbox, rest);
    let id = u32::from_be_bytes(answer[4..8].try_into().expect("four bytes"));
    let (status, delivered) = (answer[8], answer[9] != 0);
    answer.drain(..HEAD);
    let outcome = if status == 0 { Ok(answer) } else { Err((Refusal::from_status(status), String::from_utf8_lossy(&answer).into_owned())) };
    Ok(Some(Reply { id, delivered, outcome }))
}

/// The picture of an answer, and the width and height that come after it.
pub fn picture(mut answer: Vec<u8>) -> Outcome<(Vec<u8>, u32, u32)> {
    let end = answer.len().saturating_sub(8);
    let mut size = Reader::new(&answer[end..]);
    let (width, height) = (size.int()?.unsigned_abs(), size.int()?.unsigned_abs());
    answer.truncate(end);
    Ok((answer, width, height))
}

/// Screen pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Bounds {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// The default display as the user sees it, so its size turns with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Display {
    pub width: i32,
    pub height: i32,
    pub density_dpi: i32,
    /// Quarter turns from the device's natural orientation, as `Surface.ROTATION_*` counts them.
    pub rotation: i32,
    /// The height of the strip along the bottom in which a touch starts Android's Home and Recents gestures. 0 with
    /// navigation buttons, and where Android does not tell.
    pub gesture_strip: i32,
}

impl Display {
    /// The part of the screen that starts a gesture of Android's own, if any does.
    pub fn gestures(&self) -> Option<Bounds> {
        (self.width > 0 && self.height > 0 && self.gesture_strip > 0).then(|| Bounds {
            left: 0,
            top: self.height.saturating_sub(self.gesture_strip).max(0),
            right: self.width,
            bottom: self.height,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hello {
    pub sdk: u32,
    pub release: String,
    pub model: String,
    pub characteristics: String,
    pub avd: Option<String>,
    pub factory_locale: Option<String>,
    pub hosting: String,
    pub display: Display,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub id: i32,
    /// An `AccessibilityWindowInfo.TYPE_*`.
    pub kind: u8,
    pub active: bool,
    /// Windows with a higher one are in front.
    pub layer: i32,
    pub bounds: Bounds,
    /// The box of what takes touches, which a window can keep smaller than itself.
    pub touchable: Bounds,
    pub title: Option<String>,
    /// Depth first; empty when the window's app did not answer.
    pub nodes: Vec<Node>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Node {
    pub depth: u32,
    pub bits: u32,
    /// The same for as long as the view behind the node lives.
    pub view: u32,
    pub bounds: Bounds,
    /// The place among its siblings in which it is drawn, later ones over earlier ones.
    pub drawing_order: u16,
    pub class: Option<String>,
    pub package: Option<String>,
    pub resource_id: Option<String>,
    pub text: Option<String>,
    pub description: Option<String>,
    pub hint: Option<String>,
    pub role_description: Option<String>,
    /// What the control says of itself in words, other than whether it is checked.
    pub state: Option<String>,
    pub actions: Vec<String>,
    pub range: Option<Range>,
}

/// Where a slider, a progress bar, or a rating stands, as `AccessibilityNodeInfo.RangeInfo` has it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range {
    pub min: f32,
    pub max: f32,
    pub current: f32,
}

/// The bits of a node, as `Tree.java` sets them.
pub mod bits {
    pub const CLICKABLE: u32 = 1;
    pub const ENABLED: u32 = 1 << 1;
    pub const FOCUSED: u32 = 1 << 2;
    pub const CHECKABLE: u32 = 1 << 3;
    pub const CHECKED: u32 = 1 << 4;
    pub const SELECTED: u32 = 1 << 5;
    pub const PASSWORD: u32 = 1 << 6;
    pub const EDITABLE: u32 = 1 << 7;
    pub const VISIBLE: u32 = 1 << 8;
    pub const SCROLLABLE: u32 = 1 << 9;
    pub const LONG_CLICKABLE: u32 = 1 << 10;
    pub const HEADING: u32 = 1 << 11;
    pub const HINT_SHOWING: u32 = 1 << 12;
    pub const FOCUSABLE: u32 = 1 << 13;
    pub const MORE_ABOVE: u32 = 1 << 14;
    pub const MORE_BELOW: u32 = 1 << 15;
    /// Children were left out.
    pub const PARTIAL: u32 = 1 << 16;
    pub const EXTRAS: u32 = 1 << 17;
    pub const MIXED: u32 = 1 << 18;
    /// What the control opens is open.
    pub const EXPANDED: u32 = 1 << 19;
    /// What the control opens is closed. A control that opens nothing has neither.
    pub const COLLAPSED: u32 = 1 << 20;
    /// A range follows.
    pub const RANGE: u32 = 1 << 21;
}

impl Node {
    pub fn has(&self, bit: u32) -> bool {
        self.bits & bit != 0
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tree {
    pub display: Display,
    /// How long nothing was drawn and no input went out; `None` while nothing watches the screen.
    pub quiet_ms: Option<u32>,
    /// How long ago the picture last changed, when it did since the last input and frames may still come that look the same.
    pub unseen_ms: Option<u32>,
    pub windows: Vec<Window>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Settled {
    pub settled: bool,
    pub frames: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LockState {
    pub locked: bool,
    /// The display is on.
    pub awake: bool,
    /// The lock asks for a PIN, a pattern, or a password.
    pub credential: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Foreground {
    pub package: Option<String>,
    pub label: Option<String>,
    pub pid: Option<u32>,
    pub is_home: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct App {
    pub package: String,
    pub label: Option<String>,
    pub version: Option<String>,
    pub system: bool,
}

/// Reads the answers. A string that came before is an index into the ones already read.
pub struct Reader<'a> {
    bytes: &'a [u8],
    strings: Vec<String>,
    expanded_bytes: usize,
}

impl<'a> Reader<'a> {
    const NULL: u16 = 0xffff;
    const NEW: u16 = 0xfffe;
    const MOST_STRINGS: usize = 0xfff0;
    /// Caps total decoded string bytes across back-references in one reply.
    const MOST_TEXT: usize = 64 << 20;

    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, strings: Vec::new(), expanded_bytes: 0 }
    }

    fn count_text(&mut self, len: usize) -> Outcome<()> {
        let next = self.expanded_bytes.saturating_add(len);
        if next > Self::MOST_TEXT {
            return Err(DriverFailure::engine("the server on the device sent more text than a reply may hold"));
        }
        self.expanded_bytes = next;
        Ok(())
    }

    fn take(&mut self, count: usize) -> Outcome<&'a [u8]> {
        let (taken, rest) =
            self.bytes.split_at_checked(count).ok_or_else(|| DriverFailure::engine("the server on the device sent an answer that ends early"))?;
        self.bytes = rest;
        Ok(taken)
    }

    fn array<const N: usize>(&mut self) -> Outcome<[u8; N]> {
        Ok(self.take(N)?.try_into().expect("as many bytes as were asked for"))
    }

    fn byte(&mut self) -> Outcome<u8> {
        Ok(self.array::<1>()?[0])
    }

    pub fn flag(&mut self) -> Outcome<bool> {
        Ok(self.byte()? != 0)
    }

    fn short(&mut self) -> Outcome<u16> {
        self.array().map(u16::from_be_bytes)
    }

    pub fn int(&mut self) -> Outcome<i32> {
        self.array().map(i32::from_be_bytes)
    }

    fn float(&mut self) -> Outcome<f32> {
        self.array().map(f32::from_be_bytes)
    }

    fn bounds(&mut self) -> Outcome<Bounds> {
        Ok(Bounds { left: self.int()?, top: self.int()?, right: self.int()?, bottom: self.int()? })
    }

    pub fn text(&mut self) -> Outcome<Option<String>> {
        match self.short()? {
            Self::NULL => Ok(None),
            Self::NEW => {
                let length = self.array().map(u32::from_be_bytes)? as usize;
                let raw = self.take(length)?;
                if self.expanded_bytes.saturating_add(raw.len()) > Self::MOST_TEXT {
                    return Err(DriverFailure::engine("the server on the device sent more text than a reply may hold"));
                }
                let text = String::from_utf8_lossy(raw).into_owned();
                self.count_text(text.len())?;
                if self.strings.len() < Self::MOST_STRINGS {
                    self.strings.push(text.clone());
                }
                Ok(Some(text))
            }
            index => match self.strings.get(usize::from(index)) {
                Some(text) => {
                    let len = text.len();
                    self.count_text(len)?;
                    Ok(Some(self.strings[usize::from(index)].clone()))
                }
                None => Err(DriverFailure::engine(format!("the server on the device named a string it never sent: {index}"))),
            },
        }
    }

    /// A text that says something: an empty one counts as absent.
    fn filled(&mut self) -> Outcome<Option<String>> {
        Ok(self.text()?.filter(|text| !text.is_empty()))
    }

    pub fn display(&mut self) -> Outcome<Display> {
        Ok(Display { width: self.int()?, height: self.int()?, density_dpi: self.int()?, rotation: self.int()?, gesture_strip: self.int()? })
    }

    pub fn hello(&mut self) -> Outcome<Hello> {
        Ok(Hello {
            sdk: self.int()?.unsigned_abs(),
            release: self.text()?.unwrap_or_default(),
            model: self.text()?.unwrap_or_default(),
            characteristics: self.text()?.unwrap_or_default(),
            avd: self.filled()?,
            factory_locale: self.filled()?,
            hosting: self.text()?.unwrap_or_default(),
            display: self.display()?,
        })
    }

    pub fn tree(&mut self) -> Outcome<Tree> {
        let display = self.display()?;
        let quiet_ms = u32::try_from(self.int()?).ok();
        let unseen_ms = u32::try_from(self.int()?).ok();
        let count = self.short()?;
        let windows = (0..count).map(|_| self.window()).collect::<Outcome<_>>()?;
        Ok(Tree { display, quiet_ms, unseen_ms, windows })
    }

    fn window(&mut self) -> Outcome<Window> {
        let mut window = Window {
            id: self.int()?,
            kind: self.byte()?,
            active: self.flag()?,
            layer: self.int()?,
            bounds: self.bounds()?,
            touchable: self.bounds()?,
            title: self.filled()?,
            nodes: Vec::new(),
        };
        if self.flag()? {
            // The children still to come at each level, so a deep tree needs no deep stack.
            let mut left = vec![1u16];
            while let Some(count) = left.last_mut() {
                if *count == 0 {
                    left.pop();
                    continue;
                }
                *count -= 1;
                let (node, children) = self.node(left.len() as u32 - 1)?;
                window.nodes.push(node);
                left.push(children);
            }
        }
        Ok(window)
    }

    fn node(&mut self, depth: u32) -> Outcome<(Node, u16)> {
        let mut node = Node {
            depth,
            bits: self.array().map(u32::from_be_bytes)?,
            view: self.array().map(u32::from_be_bytes)?,
            bounds: self.bounds()?,
            drawing_order: self.short()?,
            class: self.filled()?,
            package: self.filled()?,
            resource_id: self.filled()?,
            text: self.filled()?,
            description: self.filled()?,
            hint: self.filled()?,
            ..Node::default()
        };
        if node.has(bits::EXTRAS) {
            node.role_description = self.filled()?;
            node.state = self.filled()?;
            for _ in 0..self.byte()? {
                node.actions.extend(self.filled()?);
            }
        }
        if node.has(bits::RANGE) {
            node.range = Some(Range { min: self.float()?, max: self.float()?, current: self.float()? });
        }
        Ok((node, self.short()?))
    }

    pub fn settled(&mut self) -> Outcome<Settled> {
        Ok(Settled { settled: self.flag()?, frames: self.int()?.unsigned_abs() })
    }

    pub fn lock_state(&mut self) -> Outcome<LockState> {
        Ok(LockState { locked: self.flag()?, awake: self.flag()?, credential: self.flag()? })
    }

    pub fn foreground(&mut self) -> Outcome<Foreground> {
        let (package, label) = (self.filled()?, self.filled()?);
        Ok(Foreground { package, label, pid: u32::try_from(self.int()?).ok().filter(|pid| *pid != 0), is_home: self.flag()? })
    }

    pub fn app(&mut self) -> Outcome<App> {
        Ok(App { package: self.text()?.unwrap_or_default(), label: self.filled()?, version: self.filled()?, system: self.flag()? })
    }

    pub fn list<T>(&mut self, mut read: impl FnMut(&mut Self) -> Outcome<T>) -> Outcome<Vec<T>> {
        let count = self.int()?;
        (0..count).map(|_| read(self)).collect()
    }
}

#[cfg(test)]
pub mod tests;
