//! One window's accessibility tree, read into the raw snapshot shape
//! `nodes.ts` projects: a node per element, a ref for every control, and the
//! tree cut where the depth limit, the node budget, or the deadline stops it.
//! The items of a long list that are out of view are read last (`deferred`).
//! `status_items.rs` reads the app's status items with the same walk.

use crate::ax::{self, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::{self, Entry, Home};
use crate::roles;
use crate::windows::{self, Rect};
use serde::Serialize;
use std::collections::HashSet;
use std::hash::Hash;
use std::time::Instant;

mod chrome;
mod deferred;
use chrome::{system_title_bar_control, title_bar_band};
use deferred::Deferred;

/// The most nodes one snapshot reads; a window with more is read in part (`truncated`).
const MAX_NODES: usize = 8_000;

/// The most children read under one node; the rest are left out, and the node says so. As many as a snapshot reads in
/// all, so a long list costs only what the node budget already bounds, and a window cut short is one too large to read.
pub(crate) const MAX_CHILDREN: usize = MAX_NODES;

/// Hard cap on raw accessibility nesting depth (including transparent wrappers that do not spend `max_depth`),
/// guarding against cyclic or pathological accessibility hierarchies while failing closed.
const MAX_RAW_DEPTH: usize = 128;

/// Maximum serialized `RawNode` tree depth before multi-child transparent wrappers are collapsed
/// (each `RawNode` adds 2 JSON nesting levels, so 48 levels stays safely below NAPI/serde's 128 limit).
const MAX_PRESERVED_TREE_DEPTH: usize = 48;

/// Every attribute one request reads of a node.
const ATTRIBUTES: [&str; 19] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXIdentifier",
    "AXEnabled",
    "AXFocused",
    "AXSelected",
    "AXExpanded",
    "AXPosition",
    "AXSize",
    "AXPlaceholderValue",
    "AXHelp",
    "AXTitleUIElement",
    "AXVerticalScrollBar",
    "AXHorizontalScrollBar",
    "AXHeadingLevel",
    "AXDisclosing",
];

/// What one request reads of the window itself: its frame and title, then the title-bar buttons it names as its own,
/// from `WINDOW_BUTTONS` on.
const WINDOW_ATTRIBUTES: [&str; 7] = ["AXPosition", "AXSize", "AXTitle", "AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"];
const WINDOW_BUTTONS: usize = 3;

#[derive(Serialize)]
pub struct NativeId {
    kind: &'static str,
    value: String,
}

/// One node of a snapshot, as `nodes.ts` reads it.
#[derive(Default, Serialize)]
pub struct RawNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ref_id: Option<String>,
    pub(crate) role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<String>,
    /// A heading's level, 1-based, from `AXHeadingLevel` (macOS 26), else from the number a web view reports as the
    /// heading's value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) placeholder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) native_id: Option<NativeId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) states: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) available_actions: Vec<&'static str>,
    /// The axes a node offered `Scroll` scrolls along: `vertical`, `horizontal`, or both.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) scroll_axes: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) bounds: Option<Rect>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) subtree_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) children_count: Option<usize>,
    /// How many children of a long list the read left out because they are out of view (`deferred`): not drawn, so not
    /// a cut in what the window shows.
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) elided: usize,
    /// The deferred children this node waits for, by their place in `Walk::deferred`.
    #[serde(skip)]
    pub(crate) deferred: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) children: Vec<RawNode>,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

#[derive(Serialize)]
pub struct WindowRef {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

/// A snapshot, as `snapshot` answers.
#[derive(Serialize)]
pub struct RawSnapshot {
    snapshot_id: String,
    /// False when the read missed part of the window: the deadline stopped it, or the app did not answer for an
    /// element that still exists. What it did not reach may be there.
    complete: bool,
    /// True when the deadline stopped the read: it is incomplete because the caller's time ran out, not because the
    /// app stalled or a limit cut it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    timed_out: bool,
    /// True when the app did not answer for the window itself: the tree is a bare window, which is no window read yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    root_unread: bool,
    /// True when the node budget stopped the read.
    truncated: bool,
    /// True when a subtree was cut structurally (raw depth cap, `MAX_CHILDREN`, or an unreadable/inconsistent container)
    /// independently of any transient stall or deadline.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subtree_cut: bool,
    ref_count: usize,
    tree: RawNode,
    /// The window read; none for a read of the app's status items.
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<WindowRef>,
}

/// What a snapshot is asked for.
pub struct Request {
    pub pid: i32,
    pub max_depth: usize,
    /// Keep only controls and the nodes that hold them.
    pub interactive: bool,
    /// Read the items of a long list that are out of view, after the rest of the window, while the node budget and the
    /// deadline allow; without it they are left out (`elided`).
    pub offscreen_items: bool,
    pub deadline: Instant,
}

pub(crate) struct Walk {
    pid: i32,
    /// Where the elements being read are, which their refs carry.
    home: Home,
    /// Elements the walk does not go into, as if their parent did not list them.
    left_out: Vec<Element>,
    snapshot: String,
    max_depth: usize,
    interactive: bool,
    offscreen_items: bool,
    deadline: Instant,
    focused: Option<Element>,
    /// The app did not answer which element holds its focus in time: no node reads as focused, and the read is
    /// incomplete, never filled in from each element's own `AXFocused` (a table's cells report the table's focus).
    focus_unknown: bool,
    /// The window's own title-bar buttons, as it names them (`AXCloseButton`, ...); `None` when it names none.
    chrome: Option<Vec<Element>>,
    /// The band of the screen, top to bottom, the window's title-bar buttons sit in; `None` when it names none.
    title_bar: Option<(f64, f64)>,
    /// What macOS draws over the window's title bar as windows of the app's own (`windows::drawn_over_title_bar`), read
    /// only when a menu button sits in the title-bar band: listing every window on screen is not free.
    drawn: Option<Vec<Rect>>,
    nodes: usize,
    complete: bool,
    /// Whether the deadline stopped the read.
    timed_out: bool,
    /// Whether the app did not answer for the window itself.
    root_unread: bool,
    /// How many reads of an element that still exists failed; a parent whose subtree lost one is truncated.
    lost: usize,
    truncated: bool,
    /// Whether any subtree hit a structural cut independently of transient stalls or the deadline.
    subtree_cut: bool,
    refs: Vec<(String, Entry)>,
    /// The text of every text node read so far, in reading order, pruned ones too: a row or cell with no name of its
    /// own takes it from the text inside it.
    content: Vec<String>,
    /// The children of long lists left for the end of the read, in the order the walk met the lists.
    deferred: Vec<Deferred>,
    /// A test's stand-in for the error a node's read answers with, so a walk can take a failed read without an app.
    #[cfg(test)]
    failed: Option<ax::AXError>,
}

/// A stalled child or attribute read leaves a hole. Other errors (gone, no such value, a SwiftUI element
/// that answers `kAXErrorFailure`) are the element's own answer, so the walk leaves it out.
fn missed(error: ax::AXError) -> bool {
    error == ax::AX_CANNOT_COMPLETE
}

fn label(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

/// What a node's attributes say, read in one request.
#[derive(Default)]
struct Read {
    role: &'static str,
    ax_role: String,
    subrole: Option<String>,
    title: Option<String>,
    description: Option<String>,
    value: Option<Value>,
    identifier: Option<String>,
    enabled: Option<bool>,
    focused: Option<bool>,
    selected: Option<bool>,
    expanded: Option<bool>,
    disclosing: Option<bool>,
    bounds: Option<Rect>,
    placeholder: Option<String>,
    help: Option<String>,
    title_element: Option<Element>,
    /// A vertical scroll bar, listed as an attribute.
    vertical_bar: bool,
    /// A horizontal scroll bar, listed as an attribute.
    horizontal_bar: bool,
    heading_level: Option<u32>,
    /// The node's children, when the request that read its attributes asked for them too; `Err` when the app gave an
    /// error in their place.
    children: Option<ax::Listed>,
}

/// Reads a node's attributes, and `with_children` its children in the same request: one request fewer for every node
/// the walk goes into.
fn read(element: &Element, with_children: bool, retry: bool) -> Result<Read, ax::AXError> {
    let (mut values, children) = match with_children.then(|| element.attributes_and_children(&ATTRIBUTES)) {
        Some(Ok((values, children))) => (values, Some(children)),
        // A request that stalled may have stalled on the children alone, as a list of very many rows can: `retry`
        // asks for the attributes again without them, so the node stays and its children are read in parts.
        Some(Err(ax::AX_CANNOT_COMPLETE)) if retry => (element.attributes(&ATTRIBUTES)?, None),
        Some(Err(error)) => return Err(error),
        None => (element.attributes(&ATTRIBUTES)?, None),
    };
    let mut take = |index: usize| values[index].take();
    let ax_role = take(0).and_then(|value| value.text().map(str::to_owned)).unwrap_or_default();
    let subrole = take(1).and_then(|value| value.text().map(str::to_owned));
    let title = label(take(2).and_then(|value| value.text().map(str::to_owned)));
    let description = label(take(3).and_then(|value| value.text().map(str::to_owned)));
    let value = take(4);
    let identifier = label(take(5).and_then(|value| value.text().map(str::to_owned)));
    let enabled = take(6).and_then(|value| value.boolean());
    let focused = take(7).and_then(|value| value.boolean());
    let selected = take(8).and_then(|value| value.boolean());
    let expanded = take(9).and_then(|value| value.boolean());
    let disclosing = take(18).and_then(|value| value.boolean());
    let bounds = match (take(10), take(11)) {
        (Some(Value::Point(x, y)), Some(Value::Size(width, height))) => Some(Rect { x, y, width, height }),
        _ => None,
    };
    let placeholder = label(take(12).and_then(|value| value.text().map(str::to_owned)));
    let help = label(take(13).and_then(|value| value.text().map(str::to_owned)));
    let title_element = take(14).and_then(|value| value.element().cloned());
    // Only an element is a scroll bar: macOS may answer an attribute the area does not support with null.
    let vertical_bar = matches!(take(15), Some(Value::Element(_)));
    let horizontal_bar = matches!(take(16), Some(Value::Element(_)));
    let heading_level = level_of(take(17));
    let role = roles::role(&ax_role, subrole.as_deref());
    Ok(Read {
        role,
        ax_role,
        subrole,
        title,
        description,
        value,
        identifier,
        enabled,
        focused,
        selected,
        expanded,
        disclosing,
        bounds,
        placeholder,
        help,
        title_element,
        vertical_bar,
        horizontal_bar,
        heading_level,
        children,
    })
}

/// A heading level an app answered: a whole number from 1 up. Anything else is no level.
fn level_of(value: Option<Value>) -> Option<u32> {
    match value {
        Some(Value::Number(number)) if number.fract() == 0.0 && (1.0..=f64::from(u32::MAX)).contains(&number) => Some(number as u32),
        _ => None,
    }
}

/// The value a node shows as text. A web view reports a heading's level as its value, a number, and the heading's text
/// as its title, so a heading's number is its level and never its text.
fn shown_value(role: &str, value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::Number(_)) if role == "heading" => None,
        value => value.and_then(Value::display),
    }
}

/// The text of the element that labels another (`AXTitleUIElement`).
/// `Err` for a read the app did not answer in time: a name it may have had.
pub(crate) fn label_of(element: &Element) -> Result<Option<String>, ax::AXError> {
    let values = match element.attributes(&["AXValue", "AXTitle"]) {
        Ok(values) => values,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    Ok(values.into_iter().flatten().find_map(|value| label(value.text().map(str::to_owned))))
}

/// The part of the screen a node's children can show in, from the node's own `clip`. What a scroll area shows is its
/// own frame: its children outside it are scrolled out of view. An open menu and a popover float above the window, so
/// their items are not cut by the window's frame.
fn inner_clip(role: &str, bounds: Option<Rect>, clip: Option<Rect>) -> Option<Rect> {
    match (role, bounds) {
        ("scrollarea", Some(bounds)) => clip.map(|clip| intersect(clip, bounds)).or(Some(bounds)),
        _ if floats(role) => None,
        _ => clip,
    }
}

/// Roles that float above their window: an open menu and a popover.
fn floats(role: &str) -> bool {
    matches!(role, "menu" | "popover")
}

/// Whether a node shows as expanded. A disclosure triangle shows its state as its value, and an outline row says
/// whether its children show as `AXDisclosing`; neither has `AXExpanded`, which wins when an element has both.
fn expanded(role: &str, expanded: Option<bool>, disclosing: Option<bool>, toggle: Option<u8>) -> bool {
    expanded.or(disclosing) == Some(true) || (role == "disclosure" && toggle == Some(1))
}

/// Whether a node can be expanded or collapsed: an expandable role with an `AXPress` action or settable
/// `AXExpanded` or `AXDisclosing` (outline rows expose `AXDisclosing` only).
fn can_expand(role: &str, has_press: bool, mut settable: impl FnMut(&str) -> bool) -> bool {
    roles::expandable(role) && (has_press || settable("AXExpanded") || settable("AXDisclosing"))
}

/// Whether a node shows as selected. A menu reports its highlighted item as selected: that is where the pointer is, not
/// a choice.
fn selected(role: &str, selected: Option<bool>, toggle: Option<u8>) -> bool {
    // An AppKit tab (an AXRadioButton with the AXTabButton subrole) says it is the active one by its value, as a radio
    // button says it is checked.
    (selected == Some(true) && role != "menuitem") || (role == "tab" && toggle == Some(1))
}

/// The state a box's value shows: off, on, or mixed, from a number, a boolean, or the words toolkits use.
pub(crate) fn parse_toggle(value: Option<&Value>) -> Option<u8> {
    match value? {
        Value::Number(number) => Some(*number as u8),
        Value::Bool(value) => Some(*value as u8),
        Value::Text(text) => match text.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "checked" => Some(1),
            "0" | "false" | "off" | "unchecked" => Some(0),
            "2" | "mixed" | "indeterminate" => Some(2),
            _ => None,
        },
        _ => None,
    }
}

/// The overlap of two rectangles, empty when they do not meet.
fn intersect(a: Rect, b: Rect) -> Rect {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    Rect { x, y, width: (right - x).max(0.0), height: (bottom - y).max(0.0) }
}

/// The most ancestors `placement` walks up from an element to its window.
const MAX_ANCESTORS: usize = 256;

/// Where an element is, as far as showing it goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Placement {
    /// In its window and every scroll area it is in.
    Shown,
    /// Outside a scroll area it is in, or its window: a scroll into view can bring it back.
    ScrolledOut,
    /// In a minimized window: no scroll shows it.
    Minimized,
    /// A control with no width or height and nothing inside it: it draws nothing, wherever it is.
    Collapsed,
}

/// Where an element is now, by the test the snapshot reads `offscreen` with: its frame against the window and every
/// scroll area it is in, up to a menu or popover, which floats above the window. A minimized window shows nothing,
/// whatever its frames say. An element with no frame has no place to judge, and shows. `Err` when the app did not
/// answer in time, or with `AX_INVALID_ELEMENT` when the element or an ancestor is gone: a gone element shows nowhere.
pub(crate) fn placement(element: &Element) -> Result<Placement, ax::AXError> {
    // Every frame is read so that a stall fails the placement: a frame the app did not answer is no proof it shows.
    let frame = element.read_frame()?;
    if let Some((_, _, width, height)) = frame
        && (width <= 0.0 || height <= 0.0)
    {
        // A count the app did not answer in time is no proof the control holds nothing.
        let empty = match element.count("AXChildren") {
            Ok(count) => count == 0,
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => true,
        };
        if empty {
            return Ok(Placement::Collapsed);
        }
    }
    let mut clip: Option<Rect> = None;
    // A parent the app did not answer in time may be a scroll area that hides the element: a stall fails, never ends
    // the walk as if the window were reached.
    let parent_of = |element: &Element| match element.attribute("AXParent") {
        Ok(Value::Element(parent)) => Ok(Some(parent)),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        _ => Ok(None),
    };
    let mut next = parent_of(element)?;
    for _ in 0..MAX_ANCESTORS {
        let Some(parent) = next else { break };
        let role = match parent.attribute("AXRole") {
            Ok(value) => value.text().unwrap_or_default().to_owned(),
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => String::new(),
        };
        if floats(roles::role(&role, None)) {
            break;
        }
        if role == "AXWindow" {
            match parent.attribute("AXMinimized") {
                Ok(Value::Bool(true)) => return Ok(Placement::Minimized),
                Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                _ => {}
            }
        }
        if matches!(role.as_str(), "AXScrollArea" | "AXWindow")
            && let Some((x, y, width, height)) = parent.read_frame()?
        {
            let frame = Rect { x, y, width, height };
            clip = Some(clip.map_or(frame, |clip| intersect(clip, frame)));
        }
        if role == "AXWindow" {
            break;
        }
        next = parent_of(&parent)?;
    }
    let outside_clip = match (frame, clip) {
        (Some((x, y, width, height)), Some(clip)) => outside(Rect { x, y, width, height }, clip),
        _ => false,
    };
    Ok(if outside_clip { Placement::ScrolledOut } else { Placement::Shown })
}

/// Whether a row is scrolled out of its list and the list draws none of it (`AXVisibleChildren` empty), so its content
/// is not read. A SwiftUI `List` lists every row but builds an undrawn row's cells only when they are read, at tens of
/// milliseconds each, which made one read of a 200-row list take seconds. A row that answers no `AXVisibleChildren`, or
/// that stalls, is read whole.
fn undrawn_row(ax_role: &str, offscreen: bool, visible_children: impl FnOnce() -> Result<usize, ax::AXError>) -> bool {
    ax_role == "AXRow" && offscreen && visible_children() == Ok(0)
}

/// Whether `inner` lies wholly outside `outer`.
fn outside(inner: Rect, outer: Rect) -> bool {
    // A node with no size has no place to judge: an open menu reports a zero frame while its items have real ones.
    if inner.width <= 0.0 || inner.height <= 0.0 {
        return false;
    }
    outer.width <= 0.0
        || outer.height <= 0.0
        || inner.x + inner.width <= outer.x
        || inner.x >= outer.x + outer.width
        || inner.y + inner.height <= outer.y
        || inner.y >= outer.y + outer.height
}

/// Whether `nodes.ts` drops this wrapper and lifts its children into its parent.
/// Such a wrapper adds no level to the projected tree, so it does not spend `max_depth`,
/// while `MAX_RAW_DEPTH` and `MAX_NODES` still bound the walk.
fn transparent_wrapper(node: &RawNode) -> bool {
    if node.ref_id.is_some() || node.native_id.is_some() || node.states.contains(&"secure") {
        return false;
    }
    if node.name.is_some() || node.value.as_deref().is_some_and(|text| !text.trim().is_empty()) {
        return false;
    }
    matches!(node.role, "group" | "unknown" | "layoutitem" | "matte" | "splitter")
}

/// Why depth bounds stop descending below a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DepthStop {
    Continue,
    /// Reached the caller-configured semantic `max_depth` (report `children_count` so `maxDepth` can be raised).
    MaxDepth,
    /// Reached the hard raw nesting guard `MAX_RAW_DEPTH` (report `subtree_truncated`, not `maxDepth`).
    RawDepthCap,
}

/// The semantic level `node` sits at and whether depth limits stop before its children.
/// Transparent wrappers keep their parent's semantic level so deeply nested anonymous containers
/// do not exhaust `max_depth` on small windows; `MAX_RAW_DEPTH` still caps raw nesting against cycles.
fn depth_at(parent_level: usize, raw_depth: usize, max_depth: usize, root: bool, node: &RawNode) -> (usize, DepthStop) {
    let level = if !root && transparent_wrapper(node) { parent_level } else { parent_level + 1 };
    let stop = if level >= max_depth {
        DepthStop::MaxDepth
    } else if raw_depth >= MAX_RAW_DEPTH {
        DepthStop::RawDepthCap
    } else {
        DepthStop::Continue
    };
    (level, stop)
}

fn collapsible_transparent(node: &RawNode) -> bool {
    transparent_wrapper(node) && node.children_count.is_none() && node.elided == 0 && !(node.states.contains(&"focused") && node.states.contains(&"disabled"))
}

fn lift_transparent_child(parent: &mut RawNode, child: RawNode, kept: &mut Vec<RawNode>) {
    if child.subtree_truncated {
        parent.subtree_truncated = true;
    }
    let hidden = child.states.contains(&"hidden");
    let offscreen = !hidden && child.states.contains(&"offscreen");
    for mut grandchild in child.children {
        if hidden {
            grandchild.states.retain(|state| *state != "offscreen");
            if !grandchild.states.contains(&"hidden") {
                grandchild.states.push("hidden");
            }
        } else if offscreen && !grandchild.states.contains(&"hidden") && !grandchild.states.contains(&"offscreen") {
            grandchild.states.push("offscreen");
        }
        kept.push(grandchild);
    }
}

fn collapse_single_child_transparent(node: &mut RawNode) {
    let mut kept = Vec::with_capacity(node.children.len());
    for mut child in std::mem::take(&mut node.children) {
        collapse_single_child_transparent(&mut child);
        if collapsible_transparent(&child) && child.children.len() <= 1 {
            lift_transparent_child(node, child, &mut kept);
        } else {
            kept.push(child);
        }
    }
    node.children = kept;
}

fn collapse_deep_transparent(node: &mut RawNode, depth: usize) -> usize {
    let mut kept = Vec::with_capacity(node.children.len());
    let mut max_child_height = 0;
    for mut child in std::mem::take(&mut node.children) {
        let child_height = collapse_deep_transparent(&mut child, depth + 1);
        if collapsible_transparent(&child) && depth + child_height > MAX_PRESERVED_TREE_DEPTH {
            max_child_height = max_child_height.max(child_height.saturating_sub(1));
            lift_transparent_child(node, child, &mut kept);
        } else {
            max_child_height = max_child_height.max(child_height);
            kept.push(child);
        }
    }
    node.children = kept;
    1 + max_child_height
}

/// Collapses redundant empty/single-child transparent wrappers and any deep transparent wrappers
/// that would push serialized `RawNode` depth past `MAX_PRESERVED_TREE_DEPTH`, while preserving
/// shallow multi-child anonymous group boundaries so `nodes.ts` can scope summary ordering and
/// header-group heuristics before lifting wrappers.
fn collapse_transparent(node: &mut RawNode) {
    collapse_single_child_transparent(node);
    collapse_deep_transparent(node, 1);
}

/// Counts an element's children when traversal stops before descending (`max_depth` or `MAX_RAW_DEPTH`).
/// Falls back to a bounded 1-element ranged read and then `AXChildren` when `AXUIElementGetAttributeValueCount`
/// is unsupported or fails, failing closed on stalls or unexplained errors.
/// Returns `(count, stalled)`.
fn count_children_for_stop(
    count: impl FnOnce() -> Result<usize, ax::AXError>,
    first_child: impl FnOnce() -> Result<bool, ax::AXError>,
    all_count: impl FnOnce() -> Result<usize, ax::AXError>,
) -> (usize, bool) {
    match count() {
        Ok(count) => (count, false),
        Err(error) if missed(error) => (0, true),
        Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE) => (0, false),
        Err(_) => {
            match first_child() {
                Ok(true) => return (1, false),
                Err(error) if missed(error) => return (0, true),
                Err(ax::AX_INVALID_ELEMENT) => return (0, false),
                Ok(false) | Err(_) => {}
            }
            match all_count() {
                Ok(count) => (count, false),
                Err(error) if missed(error) => (0, true),
                Err(_) => (0, false),
            }
        }
    }
}

/// Result of reading a container's children.
#[derive(Debug, PartialEq, Eq)]
struct ChildrenRead<T> {
    items: Vec<T>,
    total: usize,
    /// True when a stall or live-list mutation race made the read incomplete (`complete = false`, retryable on `locate`).
    transient: bool,
    /// True when the subtree could not be read whole and must stay truncated (`subtree_truncated = true`).
    incomplete: bool,
}

/// Reads all children from an `AXChildren` array read, bounded by `max_children`.
fn read_all_children<T>(max_children: usize, all: impl FnOnce() -> Result<Vec<T>, ax::AXError>) -> ChildrenRead<T> {
    match all() {
        Ok(items) => {
            let total = items.len();
            ChildrenRead { items: items.into_iter().take(max_children).collect(), total, transient: false, incomplete: false }
        }
        Err(error) if missed(error) => ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
        Err(_) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
    }
}

/// Validates an atomic `AXChildren` array read against duplicates and any elements already discovered during paging.
/// On contradiction or duplicates, preserves every unique element discovered across both reads and marks the read
/// incomplete and transient so screenshots stay fail-closed while locators can retry.
fn validate_all_children<T: Eq + Hash + Clone>(
    max_children: usize,
    full: Vec<T>,
    mut existing: Vec<T>,
    seen: &mut HashSet<T>,
    reported_total: usize,
) -> ChildrenRead<T> {
    let full_total = full.len();
    let mut full_seen = HashSet::with_capacity(full_total);
    let mut full_dups = false;
    for item in &full {
        if !full_seen.insert(item.clone()) {
            full_dups = true;
        }
    }
    let covers_seen = seen.iter().all(|item| full_seen.contains(item));
    if !full_dups && covers_seen {
        ChildrenRead { items: full.into_iter().take(max_children).collect(), total: full_total, transient: false, incomplete: false }
    } else {
        for item in full {
            if seen.insert(item.clone()) && existing.len() < max_children {
                existing.push(item);
            }
        }
        let merged_total = reported_total.max(full_total).max(existing.len());
        ChildrenRead { items: existing, total: merged_total, transient: true, incomplete: true }
    }
}

/// Reads the children of a `roles::large` container (`table`, `outline`, `list`, `browser`, `grid`, `column`),
/// taking the single-call `AXUIElementCopyAttributeValues` fast path when it returns all reported children atomically,
/// paging with 1-element boundary overlap checks otherwise, and validating multi-page or partial reads against an
/// atomic `AXChildren` read whenever `total <= max_children`.
fn large_children<T: Eq + Hash + Clone>(
    max_children: usize,
    mut expired: impl FnMut() -> bool,
    count: impl FnOnce() -> Result<usize, ax::AXError>,
    mut range: impl FnMut(usize, usize) -> Result<Vec<T>, ax::AXError>,
    all: impl FnOnce() -> Result<Vec<T>, ax::AXError>,
) -> ChildrenRead<T> {
    let mut total = match count() {
        Ok(0) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Ok(total) => total,
        Err(error) if missed(error) => return ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
        Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Err(_) => {
            if expired() {
                return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: true };
            }
            return match all() {
                Ok(full) => validate_all_children(max_children, full, Vec::new(), &mut HashSet::new(), 0),
                Err(error) if missed(error) => ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
                Err(_) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
            };
        }
    };
    let want = total.min(max_children);
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut inconsistent = false;
    let mut pages = 0usize;
    while items.len() < want {
        if expired() {
            return ChildrenRead { items, total, transient: false, incomplete: true };
        }
        let overlap = usize::from(!items.is_empty());
        let start = items.len() - overlap;
        let remaining_cap = max_children - items.len() + overlap;
        match range(start, remaining_cap) {
            Ok(page) if page.is_empty() => break,
            Ok(page) => {
                pages += 1;
                if overlap == 1 {
                    if page.first() != items.last() {
                        inconsistent = true;
                        for item in page {
                            if seen.insert(item.clone()) && items.len() < max_children {
                                items.push(item);
                            }
                        }
                        break;
                    }
                    if page.len() == 1 {
                        break;
                    }
                }
                let before = items.len();
                let new_items = &page[overlap..];
                let new_len = new_items.len();
                for item in new_items {
                    if !seen.insert(item.clone()) {
                        inconsistent = true;
                        continue;
                    }
                    if items.len() < max_children {
                        items.push(item.clone());
                    }
                }
                if !inconsistent && before + new_len > total {
                    total = before + new_len;
                }
                if inconsistent {
                    break;
                }
            }
            Err(error) if missed(error) => return ChildrenRead { items, total, transient: true, incomplete: true },
            Err(ax::AX_INVALID_ELEMENT) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
            Err(_) => break,
        }
    }
    if pages == 1 && !inconsistent && items.len() >= want {
        return ChildrenRead { items, total, transient: false, incomplete: false };
    }
    if total > max_children {
        let incomplete = inconsistent || items.len() < want;
        return ChildrenRead { items, total, transient: false, incomplete };
    }
    // `total <= max_children`, yet the ranged read took multiple pages (not atomic across list mutations),
    // failed, shifted, duplicated, or returned fewer items than `count`: validate against one atomic `AXChildren`
    // read so stable small containers avoid false truncation while mutations and contradictions fail closed.
    if expired() {
        return ChildrenRead { items, total, transient: false, incomplete: true };
    }
    match all() {
        Ok(full) => validate_all_children(max_children, full, items, &mut seen, total),
        Err(error) if missed(error) => ChildrenRead { items, total, transient: true, incomplete: true },
        Err(ax::AX_INVALID_ELEMENT) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Err(_) => ChildrenRead { items, total, transient: inconsistent, incomplete: true },
    }
}

fn push(actions: &mut Vec<&'static str>, action: &'static str) {
    if !actions.contains(&action) {
        actions.push(action);
    }
}

impl Walk {
    /// What macOS draws over the title bar, read the first time it is asked for in this snapshot.
    fn drawn_rects(&mut self) -> Vec<Rect> {
        let (pid, Home::Window(window)) = (self.pid, self.home) else { return Vec::new() };
        self.drawn.get_or_insert_with(|| windows::drawn_over_title_bar(pid, window)).clone()
    }

    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    /// Whether the deadline passed: the snapshot is then incomplete, and says it ran out of time.
    pub(crate) fn out_of_time(&mut self) -> bool {
        let late = self.expired();
        self.timed_out |= late;
        self.complete &= !late;
        late
    }

    /// Whether the walk can read nothing more: the deadline passed, or the node budget is spent. The snapshot then says
    /// which: it ran out of time, or it was cut (`truncated`).
    pub(crate) fn spent(&mut self) -> bool {
        if self.out_of_time() {
            return true;
        }
        let full = self.nodes >= MAX_NODES;
        self.truncated |= full;
        full
    }

    /// Keeps the walk out of `element`: its parent reads as if it did not list it.
    pub(crate) fn leave_out(&mut self, element: Element) {
        self.left_out.push(element);
    }

    /// Records any stall or deadline expiry encountered while discovering detached open popup menus, even when
    /// discovery returns no menus to walk.
    fn record_detached_discovery(&mut self, stalled: bool, timed_out: bool, tree: &mut RawNode) {
        if stalled {
            self.lose();
            tree.subtree_truncated = true;
        }
        if timed_out || self.out_of_time() {
            self.timed_out = true;
            self.complete = false;
            tree.subtree_truncated = true;
        }
    }

    /// Notes a read of an element that still exists and did not answer: the snapshot is no longer complete.
    pub(crate) fn lose(&mut self) {
        self.complete = false;
        self.lost += 1;
    }

    /// How many holes the read has so far: a read that adds one under a node lists only some of its children.
    pub(crate) fn holes(&self) -> usize {
        self.lost
    }

    /// Whether an attribute can be set. A stall leaves a hole in the read: a field the app did not answer about is not
    /// read-only.
    fn settable(&mut self, element: &Element, name: &str) -> bool {
        element.settable(name).unwrap_or_else(|error| {
            if missed(error) {
                self.lose();
            }
            false
        })
    }

    /// The actions a control takes, in the raw vocabulary, and the axes it scrolls along when it takes `Scroll`.
    fn actions(&mut self, element: &Element, read: &Read) -> (Vec<&'static str>, Vec<&'static str>) {
        let mut out = Vec::new();
        let role = read.role;
        let names = if roles::inert(role) {
            Vec::new()
        } else {
            element.actions().unwrap_or_else(|error| {
                if missed(error) {
                    self.lose();
                }
                Vec::new()
            })
        };
        let has = |name: &str| names.iter().any(|candidate| candidate == name);
        let shows_menu = opens_menu_on_click(&read.ax_role) && has("AXShowMenu");
        if has("AXPress")
            || has("AXOpen")
            || has("AXConfirm")
            || shows_menu
            || (matches!(role, "row" | "cell" | "treeitem" | "option" | "tab") && self.settable(element, "AXSelected"))
        {
            push(&mut out, "Click");
            if roles::toggleable(role) {
                push(&mut out, "Toggle");
            }
        }
        if has("AXShowMenu") && !matches!(role, "window" | "sheet" | "dialog" | "application") {
            push(&mut out, "RightClick");
        }
        if has("AXScrollToVisible") {
            push(&mut out, "ScrollTo");
        }
        // SwiftUI gives every scroll area the page actions, also one whose content fits: only a scroll bar says a scroll
        // area scrolls. A viewport swipe goes to a node offered Scroll, so one that cannot scroll must not be.
        let (vertical, horizontal) = if role == "scrollarea" {
            (
                read.vertical_bar || crate::actions::scroll_bar(element, true).is_some(),
                read.horizontal_bar || crate::actions::scroll_bar(element, false).is_some(),
            )
        } else {
            (has("AXScrollDownByPage") || has("AXScrollUpByPage"), has("AXScrollLeftByPage") || has("AXScrollRightByPage"))
        };
        // A viewport swipe goes to a node that scrolls along its axis: a carousel does not take a swipe down.
        let mut axes = Vec::new();
        if vertical {
            axes.push("vertical");
        }
        if horizontal {
            axes.push("horizontal");
        }
        if !axes.is_empty() {
            push(&mut out, "Scroll");
        }
        let value_settable = roles::bears_value(role) && self.settable(element, "AXValue");
        // A stepper steps toward a number only when it shows one.
        let steps = (has("AXIncrement") || has("AXDecrement")) && matches!(read.value, Some(Value::Number(_)));
        if steps || value_settable {
            push(&mut out, "SetValue");
        }
        if role == "combobox" || roles::collection(role) {
            push(&mut out, "Select");
        }
        if (roles::interactive(role) || roles::collection(role)) && self.settable(element, "AXFocused") {
            push(&mut out, "SetFocus");
        }
        // An AppKit password field takes keystrokes but restricts AXSelectedText: a value it lets be set says it takes text.
        let secure = roles::is_secure_field(&read.ax_role, read.subrole.as_deref());
        if roles::takes_text(role) && ((secure && value_settable) || self.settable(element, "AXSelectedText")) {
            push(&mut out, "TypeText");
        }
        if can_expand(role, has("AXPress") || shows_menu, |name| self.settable(element, name)) {
            push(&mut out, "Expand");
            push(&mut out, "Collapse");
        }
        (out, axes)
    }

    /// The children of an element, at most `MAX_CHILDREN`, and how many it has. `listed` is what the node's own read
    /// got of them, which then needs no request here.
    fn children(&mut self, element: &Element, role: &str, listed: Option<ax::Listed>) -> ChildrenRead<Element> {
        let read = match listed {
            Some(Ok(children)) => read_all_children(MAX_CHILDREN, || Ok(children)),
            // A long list that gave an error in their place is asked again below, for its count first.
            Some(Err(error)) if !roles::large(role) => read_all_children(MAX_CHILDREN, || Err(error)),
            _ => {
                let read_all = || match element.attribute("AXChildren") {
                    Ok(Value::Array(items)) => {
                        Ok(items.into_iter().filter_map(|item| if let Value::Element(element) = item { Some(element) } else { None }).collect())
                    }
                    Ok(_) => Ok(Vec::new()),
                    Err(error) => Err(error),
                };
                if roles::large(role) {
                    large_children(
                        MAX_CHILDREN,
                        || self.out_of_time(),
                        || element.count("AXChildren"),
                        |start, max| element.elements_from("AXChildren", start, max),
                        read_all,
                    )
                } else {
                    read_all_children(MAX_CHILDREN, read_all)
                }
            }
        };
        if read.transient {
            self.lose();
        }
        read
    }

    /// A node's read. A test sets `failed` to make it answer with an AX error without asking an app.
    fn read_node(&self, element: &Element, with_children: bool, retry: bool) -> Result<Read, ax::AXError> {
        #[cfg(test)]
        if let Some(error) = self.failed {
            return Err(error);
        }
        read(element, with_children, retry)
    }

    /// Only a closed window has no tree. Any other error leaves the window unread, so it cannot prove absence.
    fn failed_root(&mut self, error: ax::AXError) -> Option<Read> {
        if error == ax::AX_INVALID_ELEMENT {
            return None;
        }
        self.lose();
        self.root_unread = true;
        Some(Read { role: "window", ax_role: "AXWindow".into(), ..Read::default() })
    }

    /// Reads one node and the levels under it. `None` for a node an interactive read leaves out, or one that is gone.
    /// `parent_level` is the parent's semantic depth (0 for the window root), `raw_depth` is the raw accessibility
    /// nesting depth (1 for the window root), and `clip` is the part of the screen the node can show in: the window,
    /// cut by every scroll area above it.
    /// `apart` asks for the node's children in a request of their own, as the node of a long list needs. An item of one
    /// (`roles::large`) is asked for them only once it is known to be drawn, since an undrawn row builds its cells when
    /// they are read (`undrawn_row`). What a scroll area holds is most often the long list itself, whose children are
    /// counted first and read in part: all of a table of 100,000 rows in one answer takes half as long again.
    pub(crate) fn node(&mut self, element: &Element, parent_level: usize, raw_depth: usize, root: bool, clip: Option<Rect>, apart: bool) -> Option<RawNode> {
        if self.nodes >= MAX_NODES {
            self.truncated = true;
            return None;
        }
        self.nodes += 1;
        // Once the app has left a request unanswered a stall is the app's, not one node's children: no second try.
        let mut read = match self.read_node(element, parent_level.saturating_add(1) < self.max_depth && raw_depth < MAX_RAW_DEPTH && !apart, self.lost == 0) {
            Ok(read) => read,
            // Still there, but the app did not answer: the read has a hole.
            Err(error) if !root && missed(error) => {
                self.lose();
                return None;
            }
            // Gone since its parent listed it, or an element that refuses reads: nothing a later read would find.
            Err(_) if !root => return None,
            Err(error) => self.failed_root(error)?,
        };
        // The window's own title-bar buttons are window chrome, never the app's controls: the window names them
        // (`chrome`), so a button of the app's content with the same subrole (a tab's close button) stays. A window that
        // names none falls back to the subrole.
        let chrome = match &self.chrome {
            Some(chrome) => chrome.contains(element),
            None => roles::window_control_name(read.subrole.as_deref()).is_some(),
        } || system_title_bar_control(raw_depth == 2, &read.ax_role, read.bounds, self.title_bar, || self.drawn_rects());
        if !root && chrome {
            return None;
        }
        let role = if root && read.role == "unknown" { "window" } else { read.role };
        let secure = roles::is_secure_field(&read.ax_role, read.subrole.as_deref());
        let (actions, scroll_axes) = self.actions(element, &read);

        // The name a control takes from its label element: a stall reading it leaves the name unknown, a hole in the read,
        // so a locator cannot take the control's absence by that name as proof.
        let labelled = match read.title_element.as_ref().map(label_of) {
            Some(Ok(text)) => text,
            Some(Err(_)) => {
                self.lose();
                None
            }
            None => None,
        };
        let text_value = if secure { None } else { shown_value(role, read.value.as_ref()) };
        let name = read
            .title
            .clone()
            .or(labelled)
            .or_else(|| read.description.clone())
            .or_else(|| if roles::text(role) { label(text_value.clone()) } else { None })
            .or_else(|| if roles::takes_text(role) { read.placeholder.clone() } else { None });
        let description = read.description.clone().filter(|description| Some(description) != name.as_ref());

        let mut states = Vec::new();
        // The app's focused element is the one source: a table's cells report the table's focus as their own.
        let focused = match &self.focused {
            Some(focused) => focused == element,
            None if self.focus_unknown => false,
            None => read.focused == Some(true),
        };
        if focused {
            states.push("focused");
        }
        if read.enabled == Some(false) {
            states.push("disabled");
        }
        if secure {
            states.push("secure");
        }
        let toggle = parse_toggle(read.value.as_ref());
        if expanded(role, read.expanded, read.disclosing, toggle) {
            states.push("expanded");
        }
        if roles::toggleable(role) {
            match toggle {
                Some(1) => states.push("checked"),
                Some(2) => states.push("indeterminate"),
                _ => {}
            }
        }
        if selected(role, read.selected, toggle) {
            states.push("selected");
        }
        if role == "button" && toggle == Some(1) && read.subrole.as_deref() == Some("AXToggleButton") {
            states.push("pressed");
        }
        if matches!(role, "textfield" | "combobox") && !actions.contains(&"SetValue") {
            states.push("readonly");
        }
        // A menu or a popover floats above the window, so the window's frame does not hide it.
        if let (false, Some(bounds), Some(clip)) = (root || floats(role), read.bounds, clip)
            && outside(bounds, clip)
        {
            states.push("offscreen");
        }

        // A table's row gets a ref whatever it offers: an NSTableView selects it through the table's AXSelectedRows,
        // which a tap uses, not an action of the row. So does an element whose one action scrolls it into view.
        let ref_id = if !root
            && (roles::interactive(role)
                || role == "row"
                || actions
                    .iter()
                    .any(|action| matches!(*action, "Click" | "SetValue" | "Select" | "Scroll" | "RightClick" | "TypeText" | "Expand" | "ScrollTo")))
        {
            let reference = format!("@{}:e{}", self.snapshot, self.refs.len() + 1);
            self.refs.push((reference.clone(), Entry { element: element.clone(), pid: self.pid, home: self.home }));
            Some(reference)
        } else {
            None
        };

        let mut node = RawNode {
            ref_id,
            role,
            name,
            value: text_value,
            description,
            hint: read.help.clone(),
            level: if role == "heading" { read.heading_level.or_else(|| level_of(read.value.clone())) } else { None },
            placeholder: read.placeholder.clone(),
            native_id: read.identifier.clone().map(|value| NativeId { kind: "ax_identifier", value }),
            states,
            available_actions: actions,
            scroll_axes,
            bounds: read.bounds,
            subtree_truncated: false,
            children_count: None,
            elided: 0,
            deferred: None,
            children: Vec::new(),
        };

        let inner = inner_clip(role, read.bounds, clip);
        let content_from = self.content.len();
        let (semantic_level, depth_stop) = depth_at(parent_level, raw_depth, self.max_depth, root, &node);
        if role == "scrollbar" {
            // A scroll bar's arrows and page areas are its parts, not controls of their own.
        } else if undrawn_row(&read.ax_role, node.states.contains(&"offscreen"), || element.count("AXVisibleChildren")) {
            // Its content is left out, as a list that adds rows as they scroll into view would show it: whole, not a
            // hole in the read. The row itself stays, hidden, so a scroll can bring it into view; `unread` says its
            // name, which a row takes from that content, is missing too, so it cannot stand for the row.
            node.states.push("unread");
        } else if depth_stop != DepthStop::Continue {
            let (count, stalled) = count_children_for_stop(
                || element.count("AXChildren"),
                || element.elements_from("AXChildren", 0, 1).map(|items| !items.is_empty()),
                || match element.attribute("AXChildren") {
                    Ok(Value::Array(items)) => Ok(items.into_iter().filter(|item| matches!(item, Value::Element(_))).count()),
                    Ok(_) => Ok(0),
                    Err(error) => Err(error),
                },
            );
            if stalled {
                self.lose();
                node.subtree_truncated = true;
            } else if count > 0 {
                if depth_stop == DepthStop::MaxDepth {
                    node.children_count = Some(count);
                } else {
                    node.subtree_truncated = true;
                    self.subtree_cut = true;
                }
            }
        } else if self.out_of_time() {
            node.subtree_truncated = match element.count("AXChildren") {
                Ok(count) => count > 0,
                Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE | ax::AX_ATTRIBUTE_UNSUPPORTED) => false,
                Err(_) => true,
            };
        } else {
            let lost = self.lost;
            let was_timed_out = self.timed_out;
            let read = self.children(element, role, read.children.take());
            let (mut children, mut count) = (read.items, read.total);
            if !self.left_out.is_empty() {
                let listed = children.len();
                children.retain(|child| !self.left_out.contains(child));
                count = count.saturating_sub(listed - children.len());
            }
            if read.incomplete || count > children.len() {
                node.subtree_truncated = true;
                if count > MAX_CHILDREN || (!read.transient && (was_timed_out || !self.timed_out)) {
                    self.subtree_cut = true;
                }
            }
            let out_of_view = self.out_of_view(role, &children, inner);
            let mut listed = Vec::new();
            let mut pending = Vec::new();
            for (index, child) in children.iter().enumerate() {
                if out_of_view.get(index) == Some(&true) {
                    pending.push((index, child.clone()));
                    continue;
                }
                if self.out_of_time() {
                    node.subtree_truncated = true;
                    break;
                }
                if self.nodes >= MAX_NODES {
                    self.truncated = true;
                    node.subtree_truncated = true;
                    break;
                }
                if let Some(child) = self.node(child, semantic_level, raw_depth + 1, false, inner, roles::large(role) || role == "scrollarea") {
                    node.children.push(child);
                    listed.push(index);
                }
            }
            if self.lost > lost {
                node.subtree_truncated = true;
            }
            self.defer(&mut node, semantic_level, raw_depth + 1, inner, listed, pending);
        }
        if opens_menu_on_click(&read.ax_role) && !node.states.contains(&"expanded") && node.children.iter().any(|child| child.role == "menu") {
            node.states.push("expanded");
        }
        if node.name.is_none() && roles::named_by_content(role) {
            node.name = content_name(&self.content[content_from..]);
        }
        if roles::text(role)
            && let Some(name) = &node.name
        {
            self.content.push(name.clone());
        }

        if self.interactive
            && !root
            && node.ref_id.is_none()
            && node.children.is_empty()
            && node.elided == 0
            && !node.subtree_truncated
            && node.children_count.is_none()
            && !node.states.contains(&"secure")
            && !(node.states.contains(&"focused") && node.states.contains(&"disabled"))
        {
            return None;
        }
        Some(node)
    }
}

/// The name a row or cell takes from the text inside it, as an accessible name comes from content: every text, in
/// reading order, joined by spaces.
pub(crate) fn content_name(texts: &[String]) -> Option<String> {
    label(Some(texts.iter().map(|text| text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ")))
}

impl Walk {
    /// A walk of elements at `home`, with nothing read yet.
    pub(crate) fn begin(request: &Request, home: Home) -> Self {
        let (focused, focus_unknown) = match Element::application(request.pid).attribute("AXFocusedUIElement") {
            Ok(Value::Element(focused)) => (Some(focused), false),
            Err(ax::AX_CANNOT_COMPLETE) => (None, true),
            _ => (None, false),
        };
        Self::focused_on(request, home, focused, focus_unknown)
    }

    /// A walk already stopped by the deadline, without sending `AXFocusedUIElement`.
    pub(crate) fn timed_out(request: &Request, home: Home) -> Self {
        let mut walk = Self::focused_on(request, home, None, false);
        walk.timed_out = true;
        walk.complete = false;
        walk
    }

    /// A walk of elements at `home` whose app holds its focus in `focused`, or did not say where (`focus_unknown`).
    fn focused_on(request: &Request, home: Home, focused: Option<Element>, focus_unknown: bool) -> Self {
        Self {
            pid: request.pid,
            home,
            left_out: Vec::new(),
            snapshot: refs::snapshot_id(),
            max_depth: request.max_depth.max(1),
            interactive: request.interactive,
            offscreen_items: request.offscreen_items,
            deadline: request.deadline,
            focused,
            focus_unknown,
            title_bar: None,
            chrome: None,
            drawn: None,
            nodes: 0,
            complete: !focus_unknown,
            timed_out: false,
            root_unread: false,
            lost: 0,
            truncated: false,
            subtree_cut: false,
            refs: Vec::new(),
            content: Vec::new(),
            deferred: Vec::new(),
            #[cfg(test)]
            failed: None,
        }
    }

    /// The ref id recorded for `target` during this walk, if `target` was emitted as a node with a ref.
    fn ref_id_of(&self, target: &Element) -> Option<&str> {
        self.refs.iter().find_map(|(reference, entry)| (&entry.element == target).then_some(reference.as_str()))
    }

    /// The snapshot of a walk that read `tree`, its refs kept for the actions that name them.
    pub(crate) fn finish(mut self, mut tree: RawNode, window: Option<WindowRef>) -> RawSnapshot {
        collapse_transparent(&mut tree);
        let ref_count = self.refs.len();
        refs::insert_all(std::mem::take(&mut self.refs));
        RawSnapshot {
            snapshot_id: self.snapshot,
            complete: self.complete,
            timed_out: self.timed_out,
            root_unread: self.root_unread,
            truncated: self.truncated,
            subtree_cut: self.subtree_cut,
            ref_count,
            tree,
            window,
        }
    }
}

/// Accessibility permission taken away during a walk answers every read with an error the walk takes for an element's
/// own answer, and leaves it out: the tree would read as complete, and empty where it was not read.
pub(crate) fn still_trusted(what: &str) -> Outcome<()> {
    if ax::trusted() {
        return Ok(());
    }
    Err(Failure::refused(codes::PERM_DENIED, format!("this process lost its Accessibility permission while it read {what}")))
}

/// Whether a control opens its own menu when clicked, so `AXShowMenu` alone counts as a click and an open `AXMenu`
/// child marks it expanded.
fn opens_menu_on_click(ax_role: &str) -> bool {
    crate::actions::is_menu_button(ax_role)
}

/// Whether `node` or any of its descendants is a `menu`.
fn has_menu(node: &RawNode) -> bool {
    node.role == "menu" || node.children.iter().any(has_menu)
}

/// Whether an `AXParent` role belongs to the app's menu bar or status bar rather than a window's popup menu.
fn is_menu_bar_parent_role(role: &str) -> bool {
    matches!(role, "AXMenuBarItem" | "AXMenuBar" | "AXExtrasMenuBar")
}

/// Whether `menu` belongs to the menu bar or status bar (`AXMenuBar` / `AXExtrasMenuBar`), which `menu.rs` and
/// `status_items.rs` own instead of a window's snapshot. Walks up `AXParent` so nested submenus are excluded too.
fn is_menu_bar_menu(menu: &Element) -> bool {
    let mut cursor = menu.element("AXParent");
    for _ in 0..16 {
        let Some(current) = cursor else { break };
        if let Some(role) = current.text("AXRole") {
            if is_menu_bar_parent_role(&role) {
                return true;
            }
            if matches!(role.as_str(), "AXWindow" | "AXApplication") {
                break;
            }
        }
        cursor = current.element("AXParent");
    }
    false
}

/// The non-menu owning `AXWindow` server id of `menu`, when macOS exposes one through `AXWindow`,
/// `AXTopLevelUIElement`, or `AXParent`.
fn explicit_menu_owner(menu: &Element, menu_ids: &[u32]) -> Option<u32> {
    for attr in ["AXWindow", "AXTopLevelUIElement"] {
        if let Some(owner) = menu.element(attr).and_then(|element| element.window_id())
            && !menu_ids.contains(&owner)
        {
            return Some(owner);
        }
    }
    let mut cursor = menu.element("AXParent");
    for _ in 0..16 {
        let Some(current) = cursor else { break };
        if current.text("AXRole").as_deref() == Some("AXWindow")
            && let Some(owner) = current.window_id()
            && !menu_ids.contains(&owner)
        {
            return Some(owner);
        }
        cursor = current.element("AXParent");
    }
    None
}

/// The app's active regular window id (`AXFocusedWindow`, else `AXMainWindow`), ignoring menu-layer windows.
fn active_regular_window_id(app: &Element, menu_ids: &[u32]) -> Option<u32> {
    for attr in ["AXFocusedWindow", "AXMainWindow"] {
        if let Some(wid) = app.element(attr).and_then(|win| win.window_id())
            && !menu_ids.contains(&wid)
        {
            return Some(wid);
        }
    }
    None
}

/// The screen bounds of an open `AXMenu`, falling back to its menu-layer window bounds or its first placed item.
fn menu_bounds(menu: &Element, fallback: Option<Rect>) -> Option<Rect> {
    if let Some((x, y, width, height)) = menu.frame()
        && width > 0.0
        && height > 0.0
    {
        return Some(Rect { x, y, width, height });
    }
    if let Some(rect) = fallback
        && rect.width > 0.0
        && rect.height > 0.0
    {
        return Some(rect);
    }
    if let Ok(children) = menu.elements("AXChildren", 4) {
        for child in children {
            if let Some((x, y, width, height)) = child.frame()
                && width > 0.0
                && height > 0.0
            {
                return Some(Rect { x, y, width, height });
            }
        }
    }
    None
}

/// Intersection area of two rectangles, or 0 when disjoint.
fn intersection_area(a: Rect, b: Rect) -> f64 {
    let x = (a.x + a.width).min(b.x + b.width) - a.x.max(b.x);
    let y = (a.y + a.height).min(b.y + b.height) - a.y.max(b.y);
    if x > 0.0 && y > 0.0 { x * y } else { 0.0 }
}

/// Margin in points around a window within which an adjacent dropped popup menu still counts as anchored to it.
const MENU_ANCHOR_MARGIN: f64 = 24.0;

fn expand_rect(rect: Rect, margin: f64) -> Rect {
    Rect { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2.0, height: rect.height + margin * 2.0 }
}

/// Decides whether a detached popup menu belongs to `target_id` rather than another window of the same process.
fn detached_menu_belongs_to_window(
    target_id: u32,
    explicit_owner: Option<u32>,
    action_owner: Option<u32>,
    active_owner: Option<u32>,
    bounds: Option<Rect>,
    regular_windows: &[(u32, Rect)],
) -> bool {
    if let Some(owner) = explicit_owner {
        return owner == target_id;
    }
    if let Some(menu_rect) = bounds {
        // Keep every window that intersects or borders the popup so an active owning window whose popup spills into a
        // neighboring window is never discarded in favor of the neighbor.
        let nearby: Vec<u32> = regular_windows
            .iter()
            .filter_map(|(wid, rect)| (intersection_area(menu_rect, expand_rect(*rect, MENU_ANCHOR_MARGIN)) > 0.0).then_some(*wid))
            .collect();
        // When only one window is near the popup's screen position, geometry alone establishes ownership and an earlier
        // click or key press in a disjoint window must not override it.
        if nearby.len() == 1 {
            return nearby[0] == target_id;
        }
        if nearby.len() > 1 {
            if let Some(action) = action_owner
                && nearby.contains(&action)
            {
                return action == target_id;
            }
            if let Some(active) = active_owner
                && nearby.contains(&active)
            {
                return active == target_id;
            }
            // Ambiguous overlapping or adjacent windows with no explicit, action, or active owner: leave unresolved.
            return false;
        }
    }
    if let Some(owner) = action_owner {
        return owner == target_id;
    }
    if let Some(active) = active_owner {
        return active == target_id;
    }
    regular_windows.len() == 1 && regular_windows[0].0 == target_id
}

/// Walks up `AXParent` from an element returned by AX hit-testing to find an enclosing `AXMenu`.
fn enclosing_menu(element: Element) -> Option<Element> {
    let mut cursor = Some(element);
    for _ in 0..8 {
        let current = cursor?;
        if current.text("AXRole").as_deref() == Some("AXMenu") {
            return Some(current);
        }
        cursor = current.element("AXParent");
    }
    None
}

/// Result of discovering detached open popup menus for a window within an optional deadline.
struct DetachedMenus {
    menus: Vec<(Element, Option<Element>)>,
    /// Whether any candidate menu stalled (`AX_CANNOT_COMPLETE`) and remained unread when discovery ended.
    stalled: bool,
    /// Whether discovery hit `deadline` before finishing every AX read.
    timed_out: bool,
}

/// Whether any candidate that stalled during discovery remained absent from the menus read by discovery's end.
fn has_unread_stalled<T: PartialEq>(stalled: &[T], found: &[T]) -> bool {
    stalled.iter().any(|candidate| !found.contains(candidate))
}

/// Open popup `AXMenu` elements owned by `pid` that belong to `window` (`target_id`) and were attached by macOS
/// outside `window`'s own `AXChildren`, along with the driver-recorded originating control when known.
/// Stops between AX reads once `deadline` expires, and reports any stalled unread candidates or deadline expiry.
#[expect(clippy::too_many_arguments, reason = "window geometry, focus, menu-window hints, and snapshot deadline")]
fn detached_open_menus_with_control(
    pid: i32,
    target_id: u32,
    window: &Element,
    window_bounds: Option<Rect>,
    focused: Option<&Element>,
    menu_windows: &[windows::MenuWindow],
    regular_windows: &[(u32, Rect)],
    deadline: Option<Instant>,
) -> DetachedMenus {
    let expired = || deadline.is_some_and(|limit| Instant::now() >= limit);
    if expired() {
        return DetachedMenus { menus: Vec::new(), stalled: false, timed_out: true };
    }
    let app = Element::application(pid);
    let menu_ids: Vec<u32> = menu_windows.iter().map(|win| win.id).collect();
    let menu_owners = windows::resolve_menu_owners(pid, &menu_ids);
    let active_owner = active_regular_window_id(&app, &menu_ids);
    let mut all_regular = regular_windows.to_vec();
    if let Some(bounds) = window_bounds
        && !all_regular.iter().any(|(wid, _)| *wid == target_id)
    {
        all_regular.push((target_id, bounds));
    }

    let mut found: Vec<(Element, Option<Rect>, Option<Element>)> = Vec::new();
    let mut stalled_candidates: Vec<Element> = Vec::new();
    let mut timed_out = expired();
    let consider = |found: &mut Vec<(Element, Option<Rect>, Option<Element>)>,
                    stalled_candidates: &mut Vec<Element>,
                    timed_out: &mut bool,
                    candidate: Element,
                    hint_menu_id: Option<u32>,
                    hint_bounds: Option<Rect>| {
        if expired() {
            *timed_out = true;
            return;
        }
        if found.iter().any(|(existing, _, _)| existing == &candidate) || is_menu_bar_menu(&candidate) {
            return;
        }
        match crate::status_items::showing(&candidate) {
            Ok(true) => {}
            Ok(false) => return,
            Err(ax::AX_CANNOT_COMPLETE) => {
                stalled_candidates.push(candidate);
                return;
            }
            Err(_) => return,
        }
        if expired() {
            *timed_out = true;
            return;
        }
        let explicit_owner = explicit_menu_owner(&candidate, &menu_ids);
        let bounds = menu_bounds(&candidate, hint_bounds);
        let owner_record = hint_menu_id
            .and_then(|id| menu_owners.get(&id))
            .or_else(|| {
                bounds.and_then(|rect| {
                    menu_windows
                        .iter()
                        .find(|mw| mw.bounds.is_some_and(|mw_rect| intersection_area(rect, mw_rect) > 0.0))
                        .and_then(|mw| menu_owners.get(&mw.id))
                })
            })
            .or_else(|| (menu_windows.len() == 1).then(|| menu_owners.get(&menu_windows[0].id)).flatten());
        let action_owner = owner_record.map(|(wid, _)| *wid);
        let origin_control = owner_record.and_then(|(_, control)| control.clone());
        if detached_menu_belongs_to_window(target_id, explicit_owner, action_owner, active_owner, bounds, &all_regular) {
            found.push((candidate, bounds, origin_control));
        }
    };

    if !timed_out && let Ok(children) = app.elements("AXChildren", 64) {
        for child in children {
            if expired() {
                timed_out = true;
                break;
            }
            if child.text("AXRole").as_deref() == Some("AXMenu") {
                consider(&mut found, &mut stalled_candidates, &mut timed_out, child, None, None);
            }
        }
    }
    if !timed_out && let Some(focused) = focused {
        let mut cursor = Some(focused.clone());
        for _ in 0..16 {
            if expired() {
                timed_out = true;
                break;
            }
            let Some(current) = cursor else { break };
            if current.text("AXRole").as_deref() == Some("AXMenu") {
                consider(&mut found, &mut stalled_candidates, &mut timed_out, current, None, None);
                break;
            }
            cursor = current.element("AXParent");
        }
    }
    if !timed_out
        && !menu_windows.is_empty()
        && let Ok(ax_wins) = windows::ax_windows(&app)
    {
        for (candidate, wid) in ax_wins {
            if expired() {
                timed_out = true;
                break;
            }
            if &candidate == window {
                continue;
            }
            let Some(menu_win) = wid.and_then(|id| menu_windows.iter().find(|mw| mw.id == id)) else {
                continue;
            };
            if candidate.text("AXRole").as_deref() == Some("AXMenu") {
                consider(&mut found, &mut stalled_candidates, &mut timed_out, candidate, Some(menu_win.id), menu_win.bounds);
                continue;
            }
            if let Ok(children) = candidate.elements("AXChildren", 16) {
                for child in children {
                    if expired() {
                        timed_out = true;
                        break;
                    }
                    if child.text("AXRole").as_deref() == Some("AXMenu") {
                        consider(&mut found, &mut stalled_candidates, &mut timed_out, child, Some(menu_win.id), menu_win.bounds);
                    }
                }
            }
            if timed_out {
                break;
            }
        }
    }
    // Standalone AppKit NSMenu.popUp(positioning:at:in:nil) opens a layer-101 window whose AXMenu is absent from
    // AXWindows and AXApplication.AXChildren, but reachable via application-scoped AX hit-testing inside its bounds.
    if !timed_out {
        for menu_win in menu_windows {
            if expired() {
                timed_out = true;
                break;
            }
            let Some(bounds) = menu_win.bounds else { continue };
            if bounds.width <= 0.0 || bounds.height <= 0.0 {
                continue;
            }
            if found.iter().any(|(_, seen, _)| seen.is_some_and(|rect| intersection_area(rect, bounds) > 0.0)) {
                continue;
            }
            let cx = bounds.x + bounds.width * 0.5;
            for fraction in [0.25, 0.5, 0.75] {
                if expired() {
                    timed_out = true;
                    break;
                }
                let cy = bounds.y + bounds.height * fraction;
                if let Ok(Some(hit)) = app.element_at(cx, cy)
                    && let Some(menu) = enclosing_menu(hit)
                {
                    consider(&mut found, &mut stalled_candidates, &mut timed_out, menu, Some(menu_win.id), Some(bounds));
                    break;
                }
            }
            if timed_out {
                break;
            }
        }
    }
    let found_menus: Vec<Element> = found.iter().map(|(menu, _, _)| menu.clone()).collect();
    let stalled = has_unread_stalled(&stalled_candidates, &found_menus);
    DetachedMenus { menus: found.into_iter().map(|(menu, _, control)| (menu, control)).collect(), stalled, timed_out: timed_out || expired() }
}

/// The first detached on-screen popup `AXMenu` owned by `window_id` of `pid`, if any.
pub(crate) fn open_popup_menu(pid: i32, window_id: u32, deadline: Instant) -> Option<Element> {
    let (menu_windows, regular_windows) = windows::menu_windows_and_regular(pid);
    if menu_windows.is_empty() {
        return None;
    }
    let window = windows::find(pid, window_id).ok()?;
    let window_bounds = window.frame().map(|(x, y, width, height)| Rect { x, y, width, height });
    let focused = Element::application(pid).element("AXFocusedUIElement");
    detached_open_menus_with_control(pid, window_id, &window, window_bounds, focused.as_ref(), &menu_windows, &regular_windows, Some(deadline))
        .menus
        .into_iter()
        .map(|(menu, _)| menu)
        .next()
}

/// The already-open detached popup `AXMenu` opened by `control` in `window_id` of `pid`, if any.
pub(crate) fn open_popup_menu_for_control(pid: i32, window_id: u32, control: &Element, deadline: Instant) -> Option<Element> {
    let (menu_windows, regular_windows) = windows::menu_windows_and_regular(pid);
    if menu_windows.is_empty() {
        return None;
    }
    let window = windows::find(pid, window_id).ok()?;
    let window_bounds = window.frame().map(|(x, y, width, height)| Rect { x, y, width, height });
    let focused = Element::application(pid).element("AXFocusedUIElement");
    detached_open_menus_with_control(pid, window_id, &window, window_bounds, focused.as_ref(), &menu_windows, &regular_windows, Some(deadline))
        .menus
        .into_iter()
        .find_map(|(menu, origin)| (origin.as_ref() == Some(control)).then_some(menu))
}

/// Marks the node identified by `ref_id` as `expanded` when it is an expandable menu/popup control (`menubutton` or
/// `combobox`) that does not already carry `expanded`, matching inline `AXMenu` children for detached popup menus
/// appended to the window root.
fn mark_expanded_by_ref(node: &mut RawNode, ref_id: &str) -> bool {
    if node.ref_id.as_deref() == Some(ref_id) {
        if matches!(node.role, "menubutton" | "combobox") && !node.states.contains(&"expanded") {
            node.states.push("expanded");
        }
        return true;
    }
    for child in &mut node.children {
        if mark_expanded_by_ref(child, ref_id) {
            return true;
        }
    }
    false
}

/// Reads window `id` of a process.
pub fn snapshot(request: Request, id: u32) -> Outcome<RawSnapshot> {
    let window = windows::find(request.pid, id)?;
    // The window must answer: one that does not is gone, or its app is.
    // One of them left unanswered is only missing, as when each was a request of its own.
    let mut own: Vec<Option<Value>> = match window.batch(WINDOW_ATTRIBUTES.iter().copied()) {
        Ok(values) => values.into_iter().map(Result::ok).collect(),
        Err(ax::AX_INVALID_ELEMENT) => return Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {id} closed"))),
        Err(ax::AX_CANNOT_COMPLETE) => {
            return Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer in time").with_details(serde_json::json!({ "retryable": true })));
        }
        Err(ax::AX_API_DISABLED) => return Err(Failure::refused(codes::PERM_DENIED, "this process has no Accessibility permission")),
        Err(_) => vec![None; WINDOW_ATTRIBUTES.len()],
    };
    // The title-bar buttons the window names as its own; none when it names none, so the walk falls back to their subrole.
    let buttons: Vec<Element> = own.drain(WINDOW_BUTTONS..).flatten().filter_map(|value| value.element().cloned()).collect();
    let window_bounds = match (&own[0], &own[1]) {
        (Some(Value::Point(x, y)), Some(Value::Size(width, height))) => Some(Rect { x: *x, y: *y, width: *width, height: *height }),
        _ => None,
    };
    let title = own[2].as_ref().and_then(|value| value.text().map(str::to_owned));
    let mut walk = Walk::begin(&request, Home::Window(id));
    walk.chrome = (!buttons.is_empty()).then_some(buttons);
    walk.title_bar = walk.chrome.as_deref().and_then(title_bar_band);
    let tree = walk
        .node(&window, 0, 1, true, window_bounds, false)
        .map(|mut tree| {
            let mut expanded_origins = Vec::new();
            // Some AppKit/SwiftUI toolbar popup menus attach outside AXWindow's own AXChildren while open on screen.
            if request.max_depth > 1 && !has_menu(&tree) && !walk.out_of_time() {
                let (menu_windows, regular_windows) = windows::menu_windows_and_regular(request.pid);
                if !menu_windows.is_empty() {
                    let focused = walk.focused.clone();
                    let discovered = detached_open_menus_with_control(
                        request.pid,
                        id,
                        &window,
                        window_bounds,
                        focused.as_ref(),
                        &menu_windows,
                        &regular_windows,
                        Some(walk.deadline),
                    );
                    walk.record_detached_discovery(discovered.stalled, discovered.timed_out, &mut tree);
                    for (menu, origin) in discovered.menus {
                        if walk.spent() {
                            tree.subtree_truncated = true;
                            break;
                        }
                        if let Some(node) = walk.node(&menu, 1, 2, false, None, false) {
                            if let Some(control) = origin {
                                expanded_origins.push(control);
                            }
                            tree.children.push(node);
                        }
                    }
                }
            }
            walk.fill(&mut tree);
            for control in expanded_origins {
                if let Some(ref_id) = walk.ref_id_of(&control).map(str::to_owned) {
                    mark_expanded_by_ref(&mut tree, &ref_id);
                }
            }
            tree
        })
        .ok_or_else(|| Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {id} could not be read")));
    still_trusted("the window")?;
    Ok(walk.finish(tree?, Some(WindowRef { id: id.to_string(), title })))
}

#[cfg(test)]
mod tests {
    use super::{
        ChildrenRead, DepthStop, MAX_NODES, MAX_RAW_DEPTH, NativeId, RawNode, Request, Walk, collapse_transparent, content_name, count_children_for_stop,
        depth_at, expanded, inner_clip, large_children, level_of, missed, outside, selected, shown_value, transparent_wrapper, undrawn_row,
    };
    use crate::ax;
    use crate::refs::Home;
    use crate::windows::Rect;
    use std::time::{Duration, Instant};

    #[test]
    fn spends_a_walk_at_the_node_budget_as_a_cut_read_and_at_the_deadline_as_a_late_one() {
        let request = |deadline| Request { pid: 0, max_depth: 8, interactive: false, offscreen_items: false, deadline };
        let mut walk = Walk::focused_on(&request(Instant::now() + Duration::from_secs(60)), Home::StatusItems, None, false);
        assert!(!walk.spent());
        walk.nodes = MAX_NODES - 1;
        assert!(!walk.spent());
        walk.nodes = MAX_NODES;
        assert!(walk.spent());
        assert!(walk.truncated && !walk.timed_out);
        let mut late = Walk::focused_on(&request(Instant::now()), Home::StatusItems, None, false);
        assert!(late.spent());
        assert!(late.timed_out && !late.complete && !late.truncated);
    }

    #[test]
    fn names_a_row_from_the_text_inside_it() {
        let texts = |items: &[&str]| items.iter().map(|text| (*text).to_owned()).collect::<Vec<_>>();
        assert_eq!(content_name(&texts(&["Item 1"])).as_deref(), Some("Item 1"));
        assert_eq!(content_name(&texts(&["Invoice 42", " ", "Paid "])).as_deref(), Some("Invoice 42 Paid"));
        assert_eq!(content_name(&texts(&[])), None);
        assert_eq!(content_name(&texts(&["  "])), None);
    }

    const WINDOW: Rect = Rect { x: 0.0, y: 0.0, width: 800.0, height: 600.0 };

    #[test]
    fn reads_a_heading_level_only_from_a_whole_number_from_one() {
        assert_eq!(level_of(Some(ax::Value::Number(2.0))), Some(2));
        for value in [Some(ax::Value::Number(0.0)), Some(ax::Value::Number(1.5)), Some(ax::Value::Number(-1.0)), Some(ax::Value::Bool(true)), None] {
            assert_eq!(level_of(value), None);
        }
    }

    #[test]
    fn reads_a_headings_number_as_its_level_and_not_its_text() {
        let level = ax::Value::Number(2.0);
        assert_eq!(shown_value("heading", Some(&level)), None);
        assert_eq!(level_of(Some(level.clone())), Some(2));
        assert_eq!(shown_value("heading", Some(&ax::Value::Text("Settings".into()))).as_deref(), Some("Settings"));
        assert_eq!(shown_value("statictext", Some(&level)).as_deref(), Some("2"));
        assert_eq!(shown_value("slider", Some(&level)).as_deref(), Some("2"));
        assert_eq!(shown_value("heading", None), None);
    }

    #[test]
    fn reads_a_node_past_the_clip_as_outside() {
        assert!(outside(Rect { x: 0.0, y: 700.0, width: 100.0, height: 20.0 }, WINDOW));
        assert!(!outside(Rect { x: 10.0, y: 10.0, width: 100.0, height: 20.0 }, WINDOW));
    }

    #[test]
    fn leaves_out_the_content_of_a_scrolled_out_row_its_list_draws_none_of() {
        assert!(undrawn_row("AXRow", true, || Ok(0)));
        // On screen, drawn, or a row that cannot say: read whole.
        assert!(!undrawn_row("AXRow", false, || Ok(0)));
        assert!(!undrawn_row("AXRow", true, || Ok(1)));
        assert!(!undrawn_row("AXRow", true, || Err(ax::AX_ATTRIBUTE_UNSUPPORTED)));
        assert!(!undrawn_row("AXRow", true, || Err(ax::AX_CANNOT_COMPLETE)));
        // Only a row: a scrolled-out group keeps its content.
        assert!(!undrawn_row("AXGroup", true, || Ok(0)));
        // An on-screen row is never asked.
        assert!(!undrawn_row("AXRow", false, || panic!("read AXVisibleChildren of a row on screen")));
    }

    #[test]
    fn counts_only_a_stall_as_a_hole_below_the_root() {
        assert!(missed(ax::AX_CANNOT_COMPLETE));
        for error in [ax::AX_INVALID_ELEMENT, ax::AX_NO_VALUE, ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_FAILURE, ax::AX_NOT_IMPLEMENTED] {
            assert!(!missed(error), "{error}");
        }
    }

    #[test]
    fn marks_a_failed_root_unread_but_skips_a_closed_window() {
        let pid = std::process::id() as i32;
        let request = || Request { pid, max_depth: 8, interactive: false, offscreen_items: false, deadline: Instant::now() + Duration::from_secs(60) };
        let window = ax::Element::application(pid);
        window.set_timeout(0.05);
        for error in [ax::AX_CANNOT_COMPLETE, ax::AX_FAILURE, ax::AX_NO_VALUE, ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_NOT_IMPLEMENTED] {
            let mut walk = Walk::focused_on(&request(), Home::Window(1), None, false);
            walk.failed = Some(error);
            let node = walk.node(&window, 0, 1, true, None, false).unwrap_or_else(|| panic!("{error} left no window"));
            assert_eq!(node.role, "window", "{error}");
            assert!(!walk.complete, "{error}");
            assert!(walk.root_unread, "{error}");
        }
        let mut closed = Walk::focused_on(&request(), Home::Window(1), None, false);
        closed.failed = Some(ax::AX_INVALID_ELEMENT);
        assert!(closed.node(&window, 0, 1, true, None, false).is_none());
        assert!(!closed.root_unread);
    }

    #[test]
    fn reads_a_disclosure_triangle_by_its_value_and_no_menu_item_as_selected() {
        assert!(expanded("disclosure", None, None, Some(1)));
        assert!(!expanded("disclosure", None, None, Some(0)));
        assert!(!expanded("checkbox", None, None, Some(1)));
        assert!(expanded("treeitem", Some(true), None, None));
        // An outline row has no AXExpanded and says it shows its children as AXDisclosing.
        assert!(expanded("treeitem", None, Some(true), None));
        assert!(!expanded("treeitem", None, Some(false), None));
        assert!(!expanded("treeitem", Some(false), Some(true), None));
        assert!(super::can_expand("treeitem", false, |name| name == "AXDisclosing"));
        assert!(!super::can_expand("treeitem", false, |_| false));
        assert!(!selected("menuitem", Some(true), None));
        assert!(selected("row", Some(true), None));
        // An AppKit tab is the active one by its value, and no other role is selected by it.
        assert!(selected("tab", None, Some(1)));
        assert!(!selected("tab", None, Some(0)));
        assert!(!selected("radiobutton", None, Some(1)));
    }

    #[test]
    fn can_expand_short_circuits_before_probing_ax_attributes() {
        let mut probed = Vec::new();
        assert!(!super::can_expand("button", true, |name| {
            probed.push(name.to_owned());
            true
        }));
        assert!(probed.is_empty());

        assert!(super::can_expand("disclosure", true, |name| {
            probed.push(name.to_owned());
            false
        }));
        assert!(probed.is_empty());

        assert!(super::can_expand("combobox", false, |name| {
            probed.push(name.to_owned());
            name == "AXExpanded"
        }));
        assert_eq!(probed, vec!["AXExpanded"]);

        probed.clear();
        assert!(super::can_expand("treeitem", false, |name| {
            probed.push(name.to_owned());
            name == "AXDisclosing"
        }));
        assert_eq!(probed, vec!["AXExpanded", "AXDisclosing"]);

        probed.clear();
        assert!(!super::can_expand("treeitem", false, |name| {
            probed.push(name.to_owned());
            false
        }));
        assert_eq!(probed, vec!["AXExpanded", "AXDisclosing"]);
    }

    #[test]
    fn leaves_a_popover_or_menu_past_the_window_unclipped() {
        // A SwiftUI popover hangs off its window: its text sits above the window's top edge.
        let above = Rect { x: 10.0, y: -37.0, width: 100.0, height: 20.0 };
        assert!(outside(above, inner_clip("group", None, Some(WINDOW)).expect("the window's clip")));
        assert_eq!(inner_clip("popover", None, Some(WINDOW)), None);
        assert_eq!(inner_clip("menu", None, Some(WINDOW)), None);
    }

    #[test]
    fn reads_a_box_state_from_a_number_a_boolean_or_a_word() {
        use super::parse_toggle;
        use crate::ax::Value;
        assert_eq!(parse_toggle(Some(&Value::Text("on".into()))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Text("off".into()))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("mixed".into()))), Some(2));
        assert_eq!(parse_toggle(Some(&Value::Number(1.0))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Bool(false))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("maybe".into()))), None);
    }

    #[test]
    fn never_reads_a_zero_size_node_as_outside() {
        // An open context menu on macOS 27: its `AXMenu` is 0x0 at the screen's corner, its items are in the window.
        assert!(!outside(Rect { x: 0.0, y: 1080.0, width: 0.0, height: 0.0 }, WINDOW));
    }

    #[test]
    fn recognizes_menu_buttons_open_menus_and_menu_bar_parents() {
        use super::{RawNode, has_menu, is_menu_bar_parent_role, opens_menu_on_click};
        assert!(opens_menu_on_click("AXMenuButton"));
        assert!(opens_menu_on_click("AXPopUpButton"));
        assert!(!opens_menu_on_click("AXButton"));

        let without_menu = RawNode { role: "window", children: vec![RawNode { role: "toolbar", ..RawNode::default() }], ..RawNode::default() };
        assert!(!has_menu(&without_menu));
        let with_menu = RawNode {
            role: "window",
            children: vec![RawNode {
                role: "toolbar",
                children: vec![RawNode { role: "menubutton", children: vec![RawNode { role: "menu", ..RawNode::default() }], ..RawNode::default() }],
                ..RawNode::default()
            }],
            ..RawNode::default()
        };
        assert!(has_menu(&with_menu));

        assert!(is_menu_bar_parent_role("AXMenuBarItem"));
        assert!(is_menu_bar_parent_role("AXMenuBar"));
        assert!(is_menu_bar_parent_role("AXExtrasMenuBar"));
        assert!(!is_menu_bar_parent_role("AXApplication"));
        assert!(!is_menu_bar_parent_role("AXWindow"));
        assert!(!is_menu_bar_parent_role("AXMenuButton"));
    }

    #[test]
    fn attributes_detached_menus_to_their_owner_window_only() {
        use super::detached_menu_belongs_to_window;
        let win_a = Rect { x: 100.0, y: 100.0, width: 320.0, height: 240.0 };
        let win_b = Rect { x: 500.0, y: 100.0, width: 320.0, height: 240.0 };
        let regular = [(1, win_a), (2, win_b)];

        // Explicit owner window wins regardless of action owner, bounds, or active window.
        let over_b = Rect { x: 540.0, y: 140.0, width: 120.0, height: 80.0 };
        assert!(detached_menu_belongs_to_window(1, Some(1), Some(2), Some(2), Some(over_b), &regular));
        assert!(!detached_menu_belongs_to_window(2, Some(1), Some(2), Some(2), Some(over_b), &regular));

        // Driver action owner wins over overlapping geometry and key window (non-key window clicked while overlapping).
        let overlapping = [(1, win_a), (2, Rect { x: 150.0, y: 120.0, width: 320.0, height: 240.0 })];
        let over_a = Rect { x: 120.0, y: 140.0, width: 180.0, height: 120.0 };
        assert!(!detached_menu_belongs_to_window(1, None, Some(2), Some(1), Some(over_a), &overlapping));
        assert!(detached_menu_belongs_to_window(2, None, Some(2), Some(1), Some(over_a), &overlapping));

        // Adjacent neighbor: popup anchored at active Window A's right edge spilling over Window B stays with Window A.
        let neighbor_b = Rect { x: 421.0, y: 100.0, width: 320.0, height: 240.0 };
        let spilling = Rect { x: 420.0, y: 150.0, width: 160.0, height: 100.0 };
        assert!(detached_menu_belongs_to_window(1, None, None, Some(1), Some(spilling), &[(1, win_a), (2, neighbor_b)]));
        assert!(!detached_menu_belongs_to_window(2, None, None, Some(1), Some(spilling), &[(1, win_a), (2, neighbor_b)]));

        // Detached popup positioned over Window A belongs only to Window A, not unrelated Window B.
        assert!(detached_menu_belongs_to_window(1, None, None, Some(1), Some(over_a), &regular));
        assert!(!detached_menu_belongs_to_window(2, None, None, Some(1), Some(over_a), &regular));

        // Background click or keyboard-opened popup over disjoint Window B: an earlier action in Window A never steals it.
        assert!(!detached_menu_belongs_to_window(1, None, Some(1), Some(1), Some(over_b), &regular));
        assert!(detached_menu_belongs_to_window(2, None, Some(1), Some(1), Some(over_b), &regular));

        // Overlapping windows break ties with active window; with no active/action/explicit owner, leave unresolved.
        assert!(detached_menu_belongs_to_window(1, None, None, Some(1), Some(over_a), &overlapping));
        assert!(!detached_menu_belongs_to_window(2, None, None, Some(1), Some(over_a), &overlapping));
        assert!(!detached_menu_belongs_to_window(1, None, None, None, Some(over_a), &overlapping));
        assert!(!detached_menu_belongs_to_window(2, None, None, None, Some(over_a), &overlapping));

        // Detached panel outside all windows uses active owner, and never leaks when neither is attributable.
        let elsewhere = Rect { x: 950.0, y: 500.0, width: 150.0, height: 90.0 };
        assert!(detached_menu_belongs_to_window(1, None, None, Some(1), Some(elsewhere), &regular));
        assert!(!detached_menu_belongs_to_window(2, None, None, Some(1), Some(elsewhere), &regular));
        assert!(!detached_menu_belongs_to_window(1, None, None, None, Some(elsewhere), &regular));
        assert!(!detached_menu_belongs_to_window(2, None, None, None, Some(elsewhere), &regular));

        // Single-window app with no active window still attributes to that only window.
        assert!(detached_menu_belongs_to_window(1, None, None, None, Some(elsewhere), &[(1, win_a)]));
    }

    #[test]
    fn records_stalled_unread_candidates_and_deadline_expiry_from_detached_menu_discovery() {
        use super::{RawNode, has_unread_stalled};

        assert!(has_unread_stalled(&[10, 20], &[20]));
        assert!(!has_unread_stalled(&[10], &[10, 20]));
        assert!(!has_unread_stalled::<u32>(&[], &[10]));

        let future = Instant::now() + Duration::from_secs(60);
        let request = |deadline| Request { pid: 0, max_depth: 8, interactive: false, offscreen_items: false, deadline };

        let mut stalled_walk = Walk::focused_on(&request(future), Home::Window(1), None, false);
        let mut tree = RawNode { role: "window", ..RawNode::default() };
        stalled_walk.record_detached_discovery(true, false, &mut tree);
        assert!(!stalled_walk.complete);
        assert_eq!(stalled_walk.holes(), 1);
        assert!(!stalled_walk.timed_out);
        assert!(tree.subtree_truncated);

        // Expiry records timeout even when discovery returned no menus.
        let mut late_walk = Walk::focused_on(&request(Instant::now()), Home::Window(1), None, false);
        let mut late_tree = RawNode { role: "window", ..RawNode::default() };
        late_walk.record_detached_discovery(false, false, &mut late_tree);
        assert!(!late_walk.complete);
        assert!(late_walk.timed_out);
        assert!(late_tree.subtree_truncated);
    }

    #[test]
    fn marks_detached_popup_menu_originating_control_as_expanded_without_affecting_context_menu_targets() {
        use super::{RawNode, mark_expanded_by_ref};

        let mut tree = RawNode {
            role: "window",
            children: vec![
                RawNode {
                    role: "toolbar",
                    children: vec![
                        RawNode { ref_id: Some("@s1:e1".into()), role: "menubutton", ..RawNode::default() },
                        RawNode { ref_id: Some("@s1:e2".into()), role: "combobox", ..RawNode::default() },
                        RawNode { ref_id: Some("@s1:e3".into()), role: "button", ..RawNode::default() },
                    ],
                    ..RawNode::default()
                },
                RawNode { role: "menu", ..RawNode::default() },
            ],
            ..RawNode::default()
        };

        // Detached popup menu's originating menubutton without AXExpanded or inline menu child becomes expanded once.
        assert!(mark_expanded_by_ref(&mut tree, "@s1:e1"));
        assert!(mark_expanded_by_ref(&mut tree, "@s1:e1"));
        assert_eq!(tree.children[0].children[0].states, vec!["expanded"]);

        // Detached popup menu's originating combobox (AXPopUpButton) becomes expanded too.
        assert!(mark_expanded_by_ref(&mut tree, "@s1:e2"));
        assert_eq!(tree.children[0].children[1].states, vec!["expanded"]);

        // Ordinary button right-clicked for a context menu is not marked expanded.
        assert!(mark_expanded_by_ref(&mut tree, "@s1:e3"));
        assert!(tree.children[0].children[2].states.is_empty());

        // Unknown ref leaves tree unchanged.
        assert!(!mark_expanded_by_ref(&mut tree, "@s1:e99"));
    }

    #[test]
    fn skips_transparent_wrappers_for_max_depth_while_keeping_semantic_nodes_and_raw_cap() {
        let anonymous_group = RawNode { role: "group", ..RawNode::default() };
        assert!(transparent_wrapper(&anonymous_group));

        // 30 nested anonymous wrappers do not spend semantic max_depth = 24.
        let mut level = 1;
        for raw_depth in 2..=31 {
            let (next_level, stop) = depth_at(level, raw_depth, 24, false, &anonymous_group);
            assert_eq!((next_level, stop), (1, DepthStop::Continue));
            level = next_level;
        }
        // A control nested inside those 30 wrappers sits at semantic level 2 and is not truncated.
        let button = RawNode { role: "button", ref_id: Some("@s:e1".into()), ..RawNode::default() };
        assert_eq!(depth_at(level, 32, 24, false, &button), (2, DepthStop::Continue));

        // Any identity, name, value, ref, secure state, non-wrapper role, or root spends a semantic level.
        let non_wrappers = [
            RawNode { role: "group", name: Some("Sidebar".into()), ..RawNode::default() },
            RawNode { role: "group", value: Some("hello".into()), ..RawNode::default() },
            RawNode { role: "group", ref_id: Some("@s:e2".into()), ..RawNode::default() },
            RawNode { role: "group", native_id: Some(NativeId { kind: "ax_identifier", value: "pane".into() }), ..RawNode::default() },
            RawNode { role: "group", states: vec!["secure"], ..RawNode::default() },
            RawNode { role: "scrollarea", ..RawNode::default() },
        ];
        for node in &non_wrappers {
            assert!(!transparent_wrapper(node), "role={}", node.role);
            assert_eq!(depth_at(23, 24, 24, false, node), (24, DepthStop::MaxDepth));
        }

        // Root always spends level 1; max_depth = 1 stops at root with MaxDepth.
        assert_eq!(depth_at(0, 1, 1, true, &anonymous_group), (1, DepthStop::MaxDepth));
        // Cyclic transparent wrappers stop fail-closed with RawDepthCap (not MaxDepth).
        assert_eq!(depth_at(1, MAX_RAW_DEPTH, 24, false, &anonymous_group), (1, DepthStop::RawDepthCap));
    }

    #[test]
    fn collapses_deep_transparent_wrappers_for_napi_serialization_and_propagates_truncation_and_visibility() {
        fn json_depth(value: &serde_json::Value) -> usize {
            match value {
                serde_json::Value::Array(items) => 1 + items.iter().map(json_depth).max().unwrap_or(0),
                serde_json::Value::Object(map) => 1 + map.values().map(json_depth).max().unwrap_or(0),
                _ => 0,
            }
        }

        // 80 nested anonymous groups (which would otherwise exceed NAPI's 128 JSON nesting limit)
        // collapse into the parent while preserving semantic children, offscreen state, and subtree_truncated.
        let mut inner = RawNode { role: "button", name: Some("Save".into()), ref_id: Some("@s:e1".into()), ..RawNode::default() };
        for i in 0..80 {
            let mut wrapper = RawNode { role: "group", children: vec![inner], ..RawNode::default() };
            if i == 10 {
                wrapper.states.push("offscreen");
            }
            if i == 0 {
                wrapper.subtree_truncated = true;
            }
            inner = wrapper;
        }
        let mut root = RawNode { role: "window", name: Some("App".into()), children: vec![inner], ..RawNode::default() };
        collapse_transparent(&mut root);
        assert!(root.subtree_truncated);
        assert_eq!(root.children.len(), 1);
        assert_eq!(root.children[0].role, "button");
        assert_eq!(root.children[0].name.as_deref(), Some("Save"));
        assert!(root.children[0].states.contains(&"offscreen"));

        let value = serde_json::to_value(&root).expect("serializes to JSON");
        assert!(json_depth(&value) < 16, "collapsed tree JSON depth should stay tiny, got {}", json_depth(&value));

        // A focused, disabled anonymous wrapper is kept so nodes.ts can record focusedDisabled and refuse typing.
        let mut disabled_root = RawNode {
            role: "window",
            name: Some("App".into()),
            children: vec![RawNode {
                role: "group",
                states: vec!["focused", "disabled"],
                children: vec![RawNode {
                    role: "group",
                    children: vec![RawNode { role: "statictext", name: Some("Label".into()), ..RawNode::default() }],
                    ..RawNode::default()
                }],
                ..RawNode::default()
            }],
            ..RawNode::default()
        };
        collapse_transparent(&mut disabled_root);
        assert_eq!(disabled_root.children.len(), 1);
        assert_eq!(disabled_root.children[0].role, "group");
        assert!(disabled_root.children[0].states.contains(&"focused"));
        assert!(disabled_root.children[0].states.contains(&"disabled"));
        assert_eq!(disabled_root.children[0].children.len(), 1);
        assert_eq!(disabled_root.children[0].children[0].role, "statictext");
    }

    #[test]
    fn preserves_shallow_multi_child_anonymous_groups_while_collapsing_deep_chains() {
        fn json_depth(value: &serde_json::Value) -> usize {
            match value {
                serde_json::Value::Array(items) => 1 + items.iter().map(json_depth).max().unwrap_or(0),
                serde_json::Value::Object(map) => 1 + map.values().map(json_depth).max().unwrap_or(0),
                _ => 0,
            }
        }

        let text = |value: &str| RawNode { role: "statictext", value: Some(value.into()), ..RawNode::default() };

        // Shallow anonymous groups holding multiple staticText siblings keep their group boundary
        // so TypeScript summary ordering (`nodes.ts`) sees each group separately.
        let mut summary_root = RawNode {
            role: "window",
            name: Some("Activity Monitor".into()),
            children: vec![
                RawNode { role: "group", children: vec![text("User"), text("16%")], ..RawNode::default() },
                RawNode { role: "group", children: vec![text("Idle"), text("74%")], ..RawNode::default() },
            ],
            ..RawNode::default()
        };
        collapse_transparent(&mut summary_root);
        assert_eq!(summary_root.children.len(), 2);
        assert_eq!(summary_root.children[0].role, "group");
        assert_eq!(summary_root.children[0].children.iter().map(|n| n.value.as_deref()).collect::<Vec<_>>(), vec![Some("User"), Some("16%")]);
        assert_eq!(summary_root.children[1].role, "group");
        assert_eq!(summary_root.children[1].children.iter().map(|n| n.value.as_deref()).collect::<Vec<_>>(), vec![Some("Idle"), Some("74%")]);

        // Deep single-child wrapper chains above a summary group still collapse cleanly without
        // flattening the inner multi-child summary group.
        let mut wrapped = RawNode { role: "group", children: vec![text("User"), text("16%")], ..RawNode::default() };
        for _ in 0..80 {
            wrapped = RawNode { role: "group", children: vec![wrapped], ..RawNode::default() };
        }
        let mut wrapped_root = RawNode { role: "window", name: Some("App".into()), children: vec![wrapped], ..RawNode::default() };
        collapse_transparent(&mut wrapped_root);
        assert_eq!(wrapped_root.children.len(), 1);
        assert_eq!(wrapped_root.children[0].role, "group");
        assert_eq!(wrapped_root.children[0].children.iter().map(|n| n.value.as_deref()).collect::<Vec<_>>(), vec![Some("User"), Some("16%")]);

        // Deeply nested multi-child anonymous groups collapse past the depth cap so JSON stays
        // safely under NAPI/serde's 128 nesting limit while retaining every leaf node.
        let mut deep = RawNode { role: "button", name: Some("Leaf".into()), ref_id: Some("@s:e1".into()), ..RawNode::default() };
        for i in 0..80 {
            deep = RawNode { role: "group", children: vec![text(&format!("item-{i}")), deep], ..RawNode::default() };
        }
        let mut deep_root = RawNode { role: "window", name: Some("Deep".into()), children: vec![deep], ..RawNode::default() };
        collapse_transparent(&mut deep_root);
        fn count_leaves(node: &RawNode) -> usize {
            if node.children.is_empty() { 1 } else { node.children.iter().map(count_leaves).sum() }
        }
        assert_eq!(count_leaves(&deep_root), 81);
        let value = serde_json::to_value(&deep_root).expect("serializes to JSON");
        assert!(json_depth(&value) < 110, "deep multi-child tree JSON depth should stay below 110, got {}", json_depth(&value));
    }

    #[test]
    fn reads_large_containers_across_pages_and_falls_back_without_false_truncation() {
        let never = || false;
        // Fast path: single ranged read requests up to max_children and returns all items without fallback.
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, max| {
                assert_eq!((start, max), (0, 8_000));
                Ok(vec!["a", "b", "c"])
            },
            || panic!("unexpected fallback"),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c"], total: 3, transient: false, incomplete: false });

        // Children added after count() are still captured on a single ranged read up to max_children.
        let read = large_children(
            8_000,
            never,
            || Ok(2),
            |start, max| {
                assert_eq!((start, max), (0, 8_000));
                Ok(vec!["a", "b", "c"])
            },
            || panic!("unexpected fallback"),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c"], total: 3, transient: false, incomplete: false });

        // Multi-page ranged read: re-reads 1 boundary element across pages and validates atomically against AXChildren.
        let backing = ["a", "b", "c", "d", "e"];
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(backing.len()),
            |start, _max| {
                calls += 1;
                let end = (start + 3).min(backing.len());
                Ok(backing[start..end].to_vec())
            },
            || Ok(backing.to_vec()),
        );
        assert_eq!(calls, 2);
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c", "d", "e"], total: 5, transient: false, incomplete: false });

        // Multi-page container that grew after count() (3 -> 4 with appended secure child):
        // atomic AXChildren validation captures the appended secure child instead of omitting it.
        let grown = ["a", "b", "c", "secure"];
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _max| {
                let end = (start + 2).min(grown.len());
                Ok(grown[start..end].to_vec())
            },
            || Ok(grown.to_vec()),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c", "secure"], total: 4, transient: false, incomplete: false });

        // Small container where ranged read returns fewer items than count (or fails):
        // falls back to AXChildren and avoids false count > children.len() truncation.
        let read = large_children(8_000, never, || Ok(3), |start, _| Ok(if start == 0 { vec!["a", "b"] } else { vec!["b"] }), || Ok(vec!["a", "b"]));
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 2, transient: false, incomplete: false });

        let read = large_children(8_000, never, || Ok(2), |_, _| Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Ok(vec!["file1", "file2"]));
        assert_eq!(read, ChildrenRead { items: vec!["file1", "file2"], total: 2, transient: false, incomplete: false });

        // Count unsupported falls back to AXChildren with duplicate validation.
        let read = large_children(8_000, never, || Err(ax::AX_NOT_IMPLEMENTED), |_, _| panic!("unexpected range"), || Ok(vec!["row1"]));
        assert_eq!(read, ChildrenRead { items: vec!["row1"], total: 1, transient: false, incomplete: false });
        let dup_read = large_children(8_000, never, || Err(ax::AX_NOT_IMPLEMENTED), |_, _| panic!("unexpected range"), || Ok(vec!["btn", "btn"]));
        assert_eq!(dup_read, ChildrenRead { items: vec!["btn"], total: 2, transient: true, incomplete: true });

        // Gone element during ranged read or fallback leaves no false truncation.
        let read = large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_INVALID_ELEMENT), || panic!("unexpected fallback"));
        assert_eq!(read, ChildrenRead { items: vec![], total: 0, transient: false, incomplete: false });
        let read = large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_FAILURE), || Err(ax::AX_INVALID_ELEMENT));
        assert_eq!(read, ChildrenRead { items: vec![], total: 0, transient: false, incomplete: false });
    }

    #[test]
    fn fails_closed_on_stalls_overlaps_deadlines_and_failed_fallbacks_in_large_containers() {
        let never = || false;
        // Count exceeding max_children keeps genuine truncation and skips full AXChildren fallback.
        let read = large_children(
            2,
            never,
            || Ok(5),
            |start, max| {
                assert_eq!((start, max), (0, 2));
                Ok(vec!["a", "b"])
            },
            || panic!("must not read all children past max_children"),
        );
        assert!(read.total > read.items.len());
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 5, transient: false, incomplete: false });

        // Stalls in count, range, or fallback always report transient = true (fail-closed, retryable).
        assert!(large_children::<&str>(8_000, never, || Err(ax::AX_CANNOT_COMPLETE), |_, _| Ok(vec![]), || Ok(vec![])).transient);
        assert!(large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_CANNOT_COMPLETE), || Ok(vec![])).transient);
        assert!(large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_FAILURE), || Err(ax::AX_CANNOT_COMPLETE)).transient);

        // Failed whole-array fallback (including AX_ATTRIBUTE_UNSUPPORTED and AX_NO_VALUE) preserves
        // already-read children (such as a secure field) and keeps total > items.len() fail-closed.
        for fallback_error in [ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_NO_VALUE, ax::AX_FAILURE] {
            let mut calls = 0;
            let read = large_children(
                8_000,
                never,
                || Ok(3),
                |_, _| {
                    calls += 1;
                    if calls == 1 { Ok(vec!["secure"]) } else { Err(ax::AX_FAILURE) }
                },
                || Err(fallback_error),
            );
            assert_eq!(read, ChildrenRead { items: vec!["secure"], total: 3, transient: false, incomplete: true });
            assert!(read.total > read.items.len());
        }

        // Contradictory whole-array fallback (omitting an already-read secure child or containing duplicates)
        // never drops the secure child and stays fail-closed (incomplete: true, transient: true so locate retries).
        for contradictory_full in [vec!["a", "b"], vec!["a", "a", "b"]] {
            let mut calls = 0;
            let read = large_children(
                8_000,
                never,
                || Ok(3),
                |_, _| {
                    calls += 1;
                    if calls == 1 { Ok(vec!["a", "secure"]) } else { Err(ax::AX_FAILURE) }
                },
                || Ok(contradictory_full.clone()),
            );
            assert!(read.incomplete);
            assert!(read.transient);
            assert!(read.items.contains(&"secure"));
        }

        // Repeated ranged pages never falsely satisfy count; they fall back to AXChildren
        // when within max_children, or stay fail-closed if fallback fails.
        let read = large_children(8_000, never, || Ok(3), |_, _| Ok(vec!["a"]), || Ok(vec!["a", "secure", "c"]));
        assert_eq!(read, ChildrenRead { items: vec!["a", "secure", "c"], total: 3, transient: false, incomplete: false });

        // Duplicate elements inside a ranged page fail closed when fallback fails.
        let read = large_children(8_000, never, || Ok(3), |_, _| Ok(vec!["a", "b", "a"]), || Err(ax::AX_FAILURE));
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 3, transient: true, incomplete: true });

        // Live list shifting across a page boundary ([a, b, secure] -> [b, secure, c]) is caught by
        // the boundary element mismatch, preserves the secure child, and fails closed as transient.
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _| {
                calls += 1;
                if calls == 1 {
                    assert_eq!(start, 0);
                    Ok(vec!["a", "b"])
                } else {
                    assert_eq!(start, 1);
                    Ok(vec!["secure", "c"])
                }
            },
            || Ok(vec!["b", "secure", "c"]),
        );
        assert!(read.incomplete);
        assert!(read.transient);
        assert!(read.items.contains(&"secure"));

        // Reorder preserving the boundary element ([a, b, secure] -> [secure, b, d]) is caught by
        // the atomic AXChildren validation after multi-page assembly, preserves secure, and fails closed.
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _| {
                calls += 1;
                if calls == 1 {
                    assert_eq!(start, 0);
                    Ok(vec!["a", "b"])
                } else {
                    assert_eq!(start, 1);
                    Ok(vec!["b", "d"])
                }
            },
            || Ok(vec!["secure", "b", "d"]),
        );
        assert!(read.incomplete);
        assert!(read.transient);
        assert!(read.items.contains(&"secure"));

        // Deadline expiration stops further ranged pages and skips the fallback read.
        let mut checks = 0;
        let mut range_calls = 0;
        let read = large_children(
            8_000,
            || {
                checks += 1;
                checks > 1
            },
            || Ok(5),
            |start, _| {
                range_calls += 1;
                assert_eq!(start, 0);
                Ok(vec!["a"])
            },
            || panic!("must not call fallback after deadline"),
        );
        assert_eq!(range_calls, 1);
        assert_eq!(read, ChildrenRead { items: vec!["a"], total: 5, transient: false, incomplete: true });

        // Deadline expiration before fallback skips all().
        let expired = std::cell::Cell::new(false);
        let read = large_children::<&str>(
            8_000,
            || expired.get(),
            || Ok(3),
            |_, _| {
                expired.set(true);
                Err(ax::AX_FAILURE)
            },
            || panic!("must not call fallback after deadline"),
        );
        assert_eq!(read, ChildrenRead { items: vec![], total: 3, transient: false, incomplete: true });
    }

    #[test]
    fn counts_children_at_depth_stop_when_count_is_unsupported_and_fails_closed() {
        // Fast path: count() succeeds.
        assert_eq!(count_children_for_stop(|| Ok(4), || panic!("unexpected range"), || panic!("unexpected all")), (4, false));
        assert_eq!(count_children_for_stop(|| Ok(0), || panic!("unexpected range"), || panic!("unexpected all")), (0, false));

        // Unsupported count() falls back to 1-element range check, then whole AXChildren.
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(true), || panic!("unexpected all")), (1, false));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(false), || Ok(2)), (2, false));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Err(ax::AX_NO_VALUE), || Ok(1)), (1, false));

        // Leaf elements whose count, range, and AXChildren all answer unsupported or AX_FAILURE report 0,
        // matching read_all_children so SwiftUI leaves at maxDepth do not falsely report max_depth truncation.
        assert_eq!(
            count_children_for_stop(|| Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Err(ax::AX_ATTRIBUTE_UNSUPPORTED)),
            (0, false)
        );
        assert_eq!(count_children_for_stop(|| Err(ax::AX_FAILURE), || Err(ax::AX_FAILURE), || Err(ax::AX_FAILURE)), (0, false));

        // Stalls report stalled = true (fail-closed).
        assert_eq!(count_children_for_stop(|| Err(ax::AX_CANNOT_COMPLETE), || Ok(false), || Ok(0)), (0, true));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Err(ax::AX_CANNOT_COMPLETE), || Ok(0)), (0, true));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(false), || Err(ax::AX_CANNOT_COMPLETE)), (0, true));
    }
}
