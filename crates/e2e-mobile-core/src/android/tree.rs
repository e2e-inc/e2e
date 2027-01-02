//! What the server's tree means to the engine: units, roles, what is in front, and which app it belongs to.

use super::protocol::{Bounds, Display, Node, Range, Tree, Window, bits};
use crate::types::*;
use std::collections::HashMap;

/// `AccessibilityWindowInfo.TYPE_*`.
const APPLICATION: u8 = 1;
const INPUT_METHOD: u8 = 2;

/// Pixels per dp on a screen of the baseline density.
const BASELINE_DPI: f64 = 160.0;

/// The packages whose windows ask something on top of an app, and are not the app.
pub const PROMPTS: [&str; 7] = [
    "android",
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
    "com.android.packageinstaller",
    "com.google.android.packageinstaller",
    "com.android.intentresolver",
    "com.android.systemui",
];

/// The id System UI gives the row of a notification, in the shade and where one comes in over an app.
const NOTIFICATION: &str = "com.android.systemui:id/expandableNotificationRow";

/// The class of a view that is nothing in particular.
const PLAIN_VIEW: &str = "android.view.View";

/// The classes Jetpack Compose names a role with.
const COMPOSE_ROLES: [&str; 5] =
    ["android.widget.Button", "android.widget.CheckBox", "android.widget.RadioButton", "android.widget.Spinner", "android.widget.NumberPicker"];

/// Turns the pixels of a screen into the session's unit and back.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geometry {
    display: Display,
    unit: AndroidCoordinates,
}

impl Geometry {
    pub fn new(display: Display, unit: AndroidCoordinates) -> Self {
        Self { display, unit }
    }

    /// Pixels per unit.
    pub fn scale(&self) -> f64 {
        match self.unit {
            AndroidCoordinates::Dp if self.display.density_dpi > 0 => f64::from(self.display.density_dpi) / BASELINE_DPI,
            AndroidCoordinates::Dp | AndroidCoordinates::Px => 1.0,
        }
    }

    pub fn unit(&self) -> CoordinateUnit {
        match self.unit {
            AndroidCoordinates::Dp => CoordinateUnit::Dp,
            AndroidCoordinates::Px => CoordinateUnit::Px,
        }
    }

    pub fn viewport(&self) -> ViewportSize {
        ViewportSize { width: f64::from(self.display.width) / self.scale(), height: f64::from(self.display.height) / self.scale() }
    }

    /// Android clips the box of a view to its parents, and one that is scrolled out of them ends before it starts.
    fn rect(&self, bounds: Bounds) -> Rect {
        let units = |pixels: f64| pixels / self.scale();
        let size = |start: i32, end: i32| units((i64::from(end) - i64::from(start)).max(0) as f64);
        Rect {
            x: units(f64::from(bounds.left)),
            y: units(f64::from(bounds.top)),
            width: size(bounds.left, bounds.right),
            height: size(bounds.top, bounds.bottom),
        }
    }

    pub fn pixels(&self, point: Point) -> Point {
        Point { x: point.x * self.scale(), y: point.y * self.scale() }
    }

    /// A point in the pixels of the screen, in the session's unit.
    pub fn units(&self, pixels: Point) -> Point {
        Point { x: pixels.x / self.scale(), y: pixels.y / self.scale() }
    }

    /// Where the strip starts, in the session's unit, in which a touch is the start of a gesture of Android's own.
    pub fn gesture_top(&self) -> Option<f64> {
        self.display.gestures().map(|strip| f64::from(strip.top) / self.scale())
    }

    /// The order `Surface.ROTATION_*` turns a phone through. A tablet starts at landscape.
    const TURNS: [Orientation; 4] = [Orientation::Portrait, Orientation::LandscapeLeft, Orientation::PortraitUpsideDown, Orientation::LandscapeRight];

    fn natural(&self) -> usize {
        let turned = self.display.rotation % 2 != 0;
        usize::from((self.display.width > self.display.height) != turned)
    }

    pub fn orientation(&self) -> Orientation {
        Self::TURNS[(self.natural() + self.display.rotation.rem_euclid(4) as usize) % 4]
    }

    pub fn rotation_for(&self, orientation: Orientation) -> usize {
        let wanted = Self::TURNS.iter().position(|turn| *turn == orientation).unwrap_or_default();
        (wanted + 4 - self.natural()) % 4
    }
}

/// The app the snapshot is about: the one in the active window, or the one under a prompt that took it over.
pub fn app_of(windows: &[Window]) -> Option<&str> {
    let is_app = |window: &Window| window.kind == APPLICATION && !window.nodes.is_empty();
    let is_prompt = |window: &Window| package(window).is_some_and(|package| PROMPTS.contains(&package));
    let active = windows.iter().find(|window| window.active && !window.nodes.is_empty());
    let app = active
        .filter(|window| is_app(window) && !is_prompt(window))
        .or_else(|| windows.iter().filter(|window| is_app(window) && !is_prompt(window)).max_by_key(|window| window.layer))
        .or(active)
        .or_else(|| windows.iter().filter(|window| is_app(window)).max_by_key(|window| window.layer));
    app.and_then(package)
}

fn package(window: &Window) -> Option<&str> {
    window.nodes.first()?.package.as_deref()
}

/// What the engine takes a tree of the server to say. Every way of reaching the server reads its trees through this, so
/// that a screen reads the same on a device and in apksim.
pub fn interpret(tree: Tree) -> Tree {
    let mut tree = fold_roles(tree);
    for window in &mut tree.windows {
        let parents = parents(&window.nodes);
        read_spinners_in(&mut window.nodes);
        hide_faded_drawings_in(&mut window.nodes, &parents);
        disable_contents_in(&mut window.nodes, &parents);
        split_number_fields_in(&mut window.nodes);
    }
    tree
}

/// Copies a Spinner's visible selected child text into its own state so `inputValue()` and `toHaveValue()` read the
/// selected option even when interactive snapshots omit the child TextView.
fn read_spinners_in(nodes: &mut [Node]) {
    for at in 0..nodes.len() {
        let node = &nodes[at];
        let is_spinner = node.class.as_deref().is_some_and(|class| class.ends_with("Spinner"));
        if !is_spinner || node.has(bits::EDITABLE) || node.state.is_some() || node.range.is_some() {
            continue;
        }
        let depth = node.depth;
        let shown: Vec<&str> = nodes[at + 1..]
            .iter()
            .take_while(|child| child.depth > depth)
            .filter(|child| child.has(bits::VISIBLE) && !child.has(bits::PASSWORD))
            .filter_map(|child| child.text.as_deref().or(child.description.as_deref()))
            .filter(|text| !text.is_empty())
            .collect();
        let value = shown.join(", ");
        if !value.is_empty() {
            nodes[at].state = Some(value);
        }
    }
}

fn is_number_text(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().any(|byte| byte.is_ascii_digit())
        && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'.' | b',' | b'-' | b'+' | b'e' | b'E'))
}

/// Android Chrome joins an `<input type="number">` value and accessible name into `text` (`"42, Quantity"`, or
/// `"Quantity"` when empty; Chrome 145+ exposes the numeric value in `state`). Splitting them once in `interpret` keeps
/// snapshots, locators, `inputValue()`, and `fill()`/`clear()` confirmation consistent.
fn split_number_fields_in(nodes: &mut [Node]) {
    for node in nodes {
        if !node.has(bits::EDITABLE) || node.has(bits::PASSWORD) || node.has(bits::HINT_SHOWING) {
            continue;
        }
        if !node.role_description.as_deref().is_some_and(|desc| desc.eq_ignore_ascii_case("spin button")) {
            continue;
        }
        if node.description.as_deref().is_some_and(|desc| !desc.is_empty()) {
            continue;
        }
        let Some(raw) = node.text.as_deref().filter(|text| !text.is_empty()) else {
            continue;
        };
        if let Some(state) = node.state.as_deref().filter(|state| is_number_text(state)) {
            if !is_number_text(raw) {
                node.description = Some(raw.to_owned());
                node.text = Some(state.to_owned());
            }
            continue;
        }
        if is_number_text(raw) {
            continue;
        }
        if let Some((head, tail)) = raw.split_once(", ")
            && is_number_text(head)
            && !tail.is_empty()
        {
            node.description = Some(tail.to_owned());
            node.text = Some(head.to_owned());
        } else {
            node.description = Some(raw.to_owned());
            node.text = None;
        }
    }
}

/// Gives each control of Jetpack Compose its role. Compose leaves the control an `android.view.View`, and names the role on a
/// child it makes up, which has nothing else to it.
pub fn fold_roles(mut tree: Tree) -> Tree {
    for window in &mut tree.windows {
        let nodes = &mut window.nodes;
        let parents = parents(nodes);
        let mut counts = vec![0u32; nodes.len()];
        let mut candidates = Vec::new();
        for (at, parent) in parents.iter().enumerate() {
            if let Some(parent) = *parent
                && names_role(nodes, at, parent)
            {
                counts[parent] += 1;
                candidates.push((at, parent));
            }
        }
        let named: Vec<(usize, usize)> = candidates.into_iter().filter(|&(_, parent)| counts[parent] == 1).collect();
        for (at, parent) in &named {
            nodes[*parent].class = nodes[*at].class.take();
            nodes[*parent].role_description = nodes[*at].role_description.take();
        }
        let mut at = 0..;
        nodes.retain(|_| at.next().is_some_and(|at| named.binary_search_by_key(&at, |(named, _)| *named).is_err()));
    }
    tree
}

/// Hides the drawings of react-native-svg that are in a faded view. They call themselves visible for where they are, whatever
/// the opacity of the views around them, unlike every view that leaves this to Android.
fn hide_faded_drawings_in(nodes: &mut [Node], parents: &[Option<usize>]) {
    let mut faded: Vec<bool> = Vec::with_capacity(nodes.len());
    for (node, &parent) in nodes.iter_mut().zip(parents) {
        let Bounds { left, top, right, bottom } = node.bounds;
        let in_faded = parent.is_some_and(|parent| faded[parent]);
        let is_drawing = node.class.as_deref().is_some_and(|class| class.starts_with("com.horcrux.svg."));
        // One without a size, as the group of a drawing has none, says nothing of what is in it.
        let says_nothing = is_drawing || !node.has(bits::VISIBLE) && (left >= right || top >= bottom);
        faded.push(if says_nothing { in_faded } else { !node.has(bits::VISIBLE) });
        if is_drawing && in_faded {
            node.bits &= !bits::VISIBLE;
        }
    }
}

/// Marks what a disabled control holds as disabled with it. Android disables one view at a time: the row of a menu is disabled
/// and its title is not, though both are grey and a tap on either does nothing. What takes a touch of its own, can be checked,
/// or scrolls says so for itself, since a disabled group still passes touches on to what is in it.
/// Only a control hands its state down: a clickable/checkable view, a `Button` subclass, or a focusable non-scrollable
/// `ViewGroup`/`View` container (such as a React Native disabled touchable whose clickable flag was cleared). A plain disabled
/// layout that takes none (such as `SwipeRefreshLayout`) keeps its children live.
fn disable_contents_in(nodes: &mut [Node], parents: &[Option<usize>]) {
    let mut handed_down: Vec<bool> = Vec::with_capacity(nodes.len());
    for (node, &parent) in nodes.iter_mut().zip(parents) {
        let is_control = takes_touches(node) || node.has(bits::CHECKABLE);
        let was_control =
            node.has(bits::FOCUSABLE) && !node.has(bits::SCROLLABLE) && matches!(node.class.as_deref(), Some("android.view.ViewGroup" | PLAIN_VIEW))
                || node.class.as_deref().is_some_and(|class| class.ends_with("Button"));
        let inherits = !is_control && !node.has(bits::SCROLLABLE) && parent.is_some_and(|parent| handed_down[parent]);
        if inherits {
            node.bits &= !bits::ENABLED;
        }
        handed_down.push(inherits || (is_control || was_control) && !node.has(bits::ENABLED));
    }
}

#[cfg(test)]
fn hide_faded_drawings(mut tree: Tree) -> Tree {
    for window in &mut tree.windows {
        let parents = parents(&window.nodes);
        hide_faded_drawings_in(&mut window.nodes, &parents);
    }
    tree
}

#[cfg(test)]
fn disable_contents(mut tree: Tree) -> Tree {
    for window in &mut tree.windows {
        let parents = parents(&window.nodes);
        disable_contents_in(&mut window.nodes, &parents);
    }
    tree
}

/// Which nodes the user sees something of, or would without the keyboard. The others are the pages beside the one that shows,
/// the screens behind it, and the second copy of a label that an app fades in. The root of a window always counts.
fn seen(nodes: &[RawNode], keyboard: &KeyboardInfo) -> Vec<bool> {
    let is_under_keyboard = |node: &RawNode| matches!(keyboard, KeyboardInfo::Visible { frame } if frame.overlaps(&node.rect));
    // How deep the seen node after this one is. It is in this one if it is deeper.
    let mut next = 0;
    let mut seen: Vec<bool> = nodes
        .iter()
        .rev()
        .map(|node| {
            let seen = !node.invisible || node.depth == 0 || next > node.depth || is_under_keyboard(node);
            next = if seen { node.depth } else { next };
            seen
        })
        .collect();
    seen.reverse();
    seen
}

/// Whether a node is there only to name the role of its parent, by a class or, as for a switch and a tab, in words. A scroll
/// container or a neighbour cuts the box of the control and not the one of the child.
/// A tab that is selected takes no click.
fn names_role(nodes: &[Node], at: usize, parent: usize) -> bool {
    let (node, control) = (&nodes[at], &nodes[parent]);
    let (inner, outer) = (node.bounds, control.bounds);
    let acts = bits::CLICKABLE | bits::CHECKABLE;
    let class = node.class.as_deref();
    control.class.as_deref() == Some(PLAIN_VIEW)
        && control.role_description.is_none()
        && control.has(acts | bits::SELECTED)
        && (class.is_some_and(|class| COMPOSE_ROLES.contains(&class)) || class == Some(PLAIN_VIEW) && node.role_description.is_some())
        && nodes.get(at + 1).is_none_or(|next| next.depth <= node.depth)
        && node.has(bits::VISIBLE)
        && !node.has(acts | bits::PARTIAL | bits::SELECTED | bits::CHECKED | bits::HEADING | bits::EDITABLE)
        && [&node.text, &node.description, &node.resource_id, &node.state, &node.hint].iter().all(|text| text.as_deref().unwrap_or_default().is_empty())
        && node.range.is_none()
        && inner.left.max(outer.left) < inner.right.min(outer.right)
        && inner.top.max(outer.top) < inner.bottom.min(outer.bottom)
}

/// The nodes of a snapshot, which are the ones the user sees something of.
pub fn shown_nodes(tree: &Tree, geometry: &Geometry) -> Vec<RawNode> {
    shown(tree, geometry).map(|(node, ..)| node).collect()
}

/// The same nodes, each with where a tap reaches it when something lies over its center: the middle of a part of it that
/// is clear, in the pixels of the screen. `None` for one that takes a tap at its center, or nowhere.
///
/// The point stays with the node that it was found for. No number tells a view of apksim from the next, so one that is
/// looked up again by its number is the root of its window.
pub fn shown_beside(tree: &Tree, geometry: &Geometry) -> (Vec<RawNode>, Vec<Option<(i32, i32)>>) {
    shown(tree, geometry).map(|(node, source, tap)| (node, tap.filter(|tap| *tap != center(&source.bounds)))).unzip()
}

/// The nodes the user sees something of, each with what the server said of it and where a tap reaches it.
fn shown<'a>(tree: &'a Tree, geometry: &Geometry) -> impl Iterator<Item = (RawNode, &'a Node, Option<(i32, i32)>)> {
    let (taps, under_gestures) = taps_and_gestures(tree);
    let nodes = nodes(tree, geometry, &taps, &under_gestures);
    let seen = seen(&nodes, &keyboard(tree, geometry));
    let sources = back_to_front(tree).into_iter().flat_map(|window| &window.nodes);
    nodes.into_iter().zip(sources).zip(taps).zip(seen).filter_map(|(((node, source), tap), seen)| seen.then_some((node, source, tap)))
}

/// The nodes of every window, the app's first and the ones in front of it after it. A tap reaches the ones that have a
/// place in `taps`.
fn nodes(tree: &Tree, geometry: &Geometry, taps: &[Option<(i32, i32)>], under_gestures: &[bool]) -> Vec<RawNode> {
    let app = app_of(&tree.windows);
    let mut nodes = Vec::with_capacity(tree.windows.iter().map(|window| window.nodes.len()).sum());
    for window in back_to_front(tree) {
        for node in &window.nodes {
            nodes.push(raw(node, window, app, nodes.len() as u32, geometry));
        }
    }
    for ((node, tap), &under_gestures) in nodes.iter_mut().zip(taps).zip(under_gestures) {
        node.hittable = tap.is_some();
        node.under_gestures = under_gestures;
    }
    nodes
}

fn back_to_front(tree: &Tree) -> Vec<&Window> {
    let mut windows: Vec<&Window> = tree.windows.iter().collect();
    windows.sort_by_key(|window| window.layer);
    windows
}

/// Whether a class is one of a text field, which Android calls editable only while it takes text.
pub fn is_field(class: &str) -> bool {
    class.ends_with("EditText") || class.ends_with("AutoCompleteTextView")
}

/// The numbers a text holds, each a run of Latin digits with at most one decimal mark in it, and a minus when one leads it.
fn numbers(text: &str) -> Vec<f64> {
    let digits = |text: &str| text.len() - text.trim_start_matches(|letter: char| letter.is_ascii_digit()).len();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(start) = text[at..].find(|letter: char| letter.is_ascii_digit()).map(|start| at + start) {
        let whole = digits(&text[start..]);
        let fraction = text[start + whole..].strip_prefix(['.', ',']).map_or(0, digits);
        at = start + whole + if fraction == 0 { 0 } else { fraction + 1 };
        let before = text[..start].strip_suffix(['-', '\u{2212}']);
        let is_negative = before.is_some_and(|before| before.chars().next_back().is_none_or(char::is_whitespace));
        let number = text[start..at].replace(',', ".").parse::<f64>();
        found.extend(number.map(|number| if is_negative { -number } else { number }));
    }
    found
}

impl Range {
    /// How far along the range the control stands, in hundredths.
    fn share(self) -> Option<f32> {
        let span = self.max - self.min;
        (span > 0.0).then(|| ((self.current - self.min) / span).clamp(0.0, 1.0) * 100.0)
    }

    /// The percentage Compose says for where the control stands: 0 and 100 at the two ends alone, and from 1 to 99 anywhere
    /// between them.
    fn compose_percent(self) -> Option<f64> {
        let share = self.share()?;
        let is_at_an_end = share <= 0.0 || share >= 100.0;
        Some(f64::from(if is_at_an_end { share } else { share.round().clamp(1.0, 99.0) }))
    }

    /// Whether `number` is where the control stands, give or take the few steps of a float that arithmetic on a range of
    /// this size adds.
    fn is_at(self, number: f64) -> bool {
        let size = f64::from(self.min.abs().max(self.max.abs()).max(self.current.abs()));
        (number - f64::from(self.current)).abs() <= 4.0 * f64::from(f32::EPSILON) * size
    }

    /// Where the control stands, as its app would write the number. A slider that snaps to steps computes it, and is at
    /// 30.000002 where it means 30.
    fn position(self) -> String {
        let current = f64::from(self.current);
        if self.is_at(current.round()) {
            return (current.round() as i64).to_string();
        }
        format!("{current:.5e}").parse::<f64>().unwrap_or(current).to_string()
    }

    /// Whether a state says no more than the range does, as the ones do that a toolkit writes when the app wrote none:
    /// "30%" of a `SeekBar`, "30 percent." of Compose, "30.0" of a Material 3 `Slider`. Words an app wrote stay its value:
    /// "4 of 5", "Loud", "3 stars", "$120", "0 seconds".
    ///
    /// A percentage is told by its number and its form, since Compose writes the word in the language of the device. A
    /// `SeekBar` writes the share rounded, with a percent sign and no word. Compose writes the number of
    /// [`Range::compose_percent`] in a sentence, which in most of its languages ends in a full stop ("30 percent.",
    /// "30 Prozent."), and in three is the number with a percent sign. Beside the number a percentage holds words, a
    /// percent sign, and the marks of a right-to-left script, and no other sign.
    ///
    /// So "0 seconds" at the start of a range and "30 dB" on a range of 0 to 100 stay the words of their app, as "$50"
    /// does. What cannot be told from a percentage is a sentence of an app with the same number in it: "30 dB." on a range
    /// of 0 to 100, "0 sec." at the start of any. And Compose keeps its words in a language whose sentence ends otherwise
    /// or holds another sign: "30 prosenttia" in Finnish, "30パーセント。" in Japanese, "Процентов: 30." in Russian.
    fn is_restated_by(self, state: &str) -> bool {
        const MARKS: [char; 3] = ['\u{200e}', '\u{200f}', '\u{61c}'];
        let state = &latin_digits(state);
        let [number] = numbers(state)[..] else { return false };
        let is_bare = state.trim().chars().all(|letter| letter.is_ascii_digit() || ['.', ',', '-', '\u{2212}'].contains(&letter));
        let writes_percent = |letter: char| letter.is_alphanumeric() || letter.is_whitespace() || "%\u{66a}.,".contains(letter) || MARKS.contains(&letter);
        let has_sign = state.contains(['%', '\u{66a}']);
        let is_sentence = state.trim_end_matches(|letter: char| letter.is_whitespace() || MARKS.contains(&letter)).ends_with('.');
        let is_rounded = self.share().is_some_and(|share| (number - f64::from(share)).abs() <= 0.5);
        let is_of_seek_bar = has_sign && !state.chars().any(char::is_alphabetic) && is_rounded;
        let is_of_compose = (has_sign || is_sentence) && self.compose_percent() == Some(number);
        let is_percentage = state.chars().all(writes_percent) && (is_of_seek_bar || is_of_compose);
        is_percentage || is_bare && self.is_at(number)
    }

    /// Whether a text names where the control stands.
    fn is_named_in(self, text: &str) -> bool {
        let text = latin_digits(text);
        numbers(&text).into_iter().any(|number| self.is_at(number))
    }
}

/// Converts non-ASCII decimal digits (Arabic-Indic, Persian, Devanagari, Bengali, Tibetan, Myanmar) and the Arabic
/// decimal separator to ASCII so localized range percentages (such as `"٣٠٪"`) match their numeric value.
fn latin_digits(text: &str) -> String {
    const ZEROS: [char; 6] = ['\u{660}', '\u{6f0}', '\u{966}', '\u{9e6}', '\u{f20}', '\u{1040}'];
    let latin = |letter: char| {
        let digit = ZEROS.iter().find_map(|&zero| (letter as u32).checked_sub(zero as u32).filter(|digit| *digit < 10));
        digit.map_or(if letter == '\u{66b}' { '.' } else { letter }, |digit| char::from(b'0' + digit as u8))
    };
    text.chars().map(latin).collect()
}

/// What a node says of itself beside its text: its description, and its state. The state of a control with a range is the
/// words its app has for where it stands, or else the number.
///
/// Android has a state description for those words. React Native does not use it: it writes `accessibilityValue.text` at the
/// end of the description, after the label and a comma, and the label is nowhere else. So a description that ends in a part
/// naming where the control stands is taken apart there. A label with a comma of its own stays whole, since nothing tells its
/// last part from a value in words.
fn spoken(node: &Node) -> (Option<String>, Option<String>) {
    let (description, state) = (node.description.clone(), node.state.clone());
    let Some(range) = node.range else { return (description, state) };
    if let Some(state) = state {
        return (description, Some(if range.is_restated_by(&state) { range.position() } else { state }));
    }
    match description.as_deref().and_then(|description| description.rsplit_once(", ")) {
        Some((label, value)) if range.is_named_in(value) => (Some(label.to_owned()), Some(value.to_owned())),
        _ => (description, Some(range.position())),
    }
}

fn raw(node: &Node, window: &Window, app: Option<&str>, index: u32, geometry: &Geometry) -> RawNode {
    let secure = node.has(bits::PASSWORD);
    let editable = node.has(bits::EDITABLE);
    let hint_showing = node.has(bits::HINT_SHOWING);
    let (description, state) = spoken(node);
    let label = node.text.clone().or_else(|| description.clone());
    let is_field = editable || node.class.as_deref().is_some_and(is_field);
    let value = match () {
        () if secure => None,
        () if is_field => node.text.clone().filter(|_| !hint_showing),
        () => state,
    };
    // Drop content_description only when it repeats visible text (or an empty field's hint), not when it is the only text.
    let is_repeat = |description: &String| {
        if is_field { node.text.is_none() && node.hint.as_ref() == Some(description) } else { node.text.as_ref() == Some(description) }
    };
    let is_toggle = node.has(bits::CHECKABLE)
        || node.class.as_deref().is_some_and(|c| {
            c.ends_with("CheckBox") || c.ends_with("Switch") || c.ends_with("ToggleButton") || c.ends_with("RadioButton") || c.ends_with("CompoundButton")
        })
        || node.role_description.as_deref().is_some_and(|r| r.eq_ignore_ascii_case("checkbox") || r.eq_ignore_ascii_case("switch"));
    let is_mixed = node.has(bits::MIXED)
        || (is_toggle && value.as_deref().is_some_and(|v| v.eq_ignore_ascii_case("partially checked") || v.eq_ignore_ascii_case("indeterminate")));
    let checked = if is_mixed { Some(Checked::Mixed(Mixed::Mixed)) } else { node.has(bits::CHECKABLE).then_some(Checked::State(node.has(bits::CHECKED))) };
    RawNode {
        role_description: node.role_description.clone(),
        content_description: description.filter(|description| !is_repeat(description)),
        label,
        value,
        identifier: node.resource_id.clone(),
        placeholder: node.hint.clone(),
        rect: geometry.rect(node.bounds),
        enabled: node.has(bits::ENABLED),
        selected: node.has(bits::SELECTED),
        checked,
        expanded: node.has(bits::EXPANDED).then_some(true).or_else(|| node.has(bits::COLLAPSED).then_some(false)),
        focused: node.has(bits::FOCUSED),
        secure,
        editable: Some(editable),
        hint_showing,
        heading: node.has(bits::HEADING),
        scrollable: node.has(bits::SCROLLABLE),
        hidden_above: node.has(bits::MORE_ABOVE),
        hidden_below: node.has(bits::MORE_BELOW),
        touchable: Some(takes_touches(node)),
        invisible: !node.has(bits::VISIBLE),
        actions: node.actions.clone(),
        view_id: Some(node.view),
        window_id: stands_for_the_screen(window).then(|| window.id.to_string()),
        window_title: window.title.clone(),
        bundle_id: node.package.clone().filter(|package| Some(package.as_str()) != app),
        on_keyboard: window.kind == INPUT_METHOD,
        ..RawNode::new(index, node.depth, node.class.clone().unwrap_or_else(|| "android.view.View".into()))
    }
}

/// Whether a window can take the place of the screen, which the engine tells by the windows its nodes name. A toast takes
/// no touch anywhere: it is over the screen for a moment, and the screen under it is the one that was there.
fn stands_for_the_screen(window: &Window) -> bool {
    let Bounds { left, top, right, bottom } = window.touchable;
    left < right && top < bottom
}

/// Whether a window holds an app or what took its place, and is no bar around one.
fn holds_content(window: &Window) -> bool {
    window.kind == APPLICATION || window.active && window.kind != INPUT_METHOD
}

/// What to say of a tree that tells nothing of what is on the screen: no window answered, or only the bars around one that
/// did not.
pub fn unanswered(tree: &Tree) -> Option<&'static str> {
    let answered = |window: &Window| !window.nodes.is_empty();
    let silent = !tree.windows.iter().any(|window| window.kind != INPUT_METHOD && answered(window));
    let missing_active = tree.windows.iter().any(|window| window.active && holds_content(window) && !answered(window));
    let (told, untold): (Vec<&Window>, Vec<&Window>) = tree.windows.iter().filter(|window| holds_content(window)).partition(|window| answered(window));
    (silent || missing_active || told.is_empty() && !untold.is_empty()).then_some("no window of the device answered, so the screen is off or its app is busy")
}

/// Where the content of the screen is missing: the windows that did not answer, and the views that gave fewer children than
/// they count. Keys and status icons that come and go say nothing about it.
pub fn gaps(tree: &Tree) -> Vec<Gap> {
    let content = tree.windows.iter().filter(|window| holds_content(window));
    let of_window = |window: &Window| {
        let views = window.nodes.iter().filter(|node| node.has(bits::PARTIAL)).map(|node| Gap::Children(window.id, node.view));
        window.nodes.is_empty().then_some(Gap::Window(window.id)).into_iter().chain(views).collect::<Vec<_>>()
    };
    content.flat_map(of_window).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gap {
    Window(i32),
    Children(i32, u32),
}

pub fn snapshot(tree: &Tree, geometry: &Geometry, params: &SnapshotParams, app_names: &HashMap<String, Option<String>>) -> RawSnapshot {
    let app = app_of(&tree.windows);
    let mut nodes =
        if params.interactive_only { interactive(shown(tree, geometry).map(|(node, source, _)| (node, source))) } else { shown_nodes(tree, geometry) };
    (0..).zip(&mut nodes).for_each(|(index, node)| node.index = index);
    let is_whole = tree.windows.iter().any(holds_content) && gaps(tree).is_empty();
    RawSnapshot {
        nodes,
        viewport: geometry.viewport(),
        scale: geometry.scale(),
        unit: geometry.unit(),
        orientation: geometry.orientation(),
        app_name: app.and_then(|app| app_names.get(app)?.clone()),
        app_bundle_id: app.map(str::to_owned),
        keyboard: keyboard(tree, geometry),
        gesture_top: geometry.gesture_top(),
        truncated: !is_whole,
    }
}

/// The software keyboard, by the part of its window that is on the screen. It is off it while the keyboard slides in or out.
fn keyboard(tree: &Tree, geometry: &Geometry) -> KeyboardInfo {
    if tree.windows.is_empty() {
        return KeyboardInfo::Unknown;
    }
    let Display { width, height, .. } = tree.display;
    let on_screen = |window: &Window| {
        let Bounds { left, top, right, bottom } = window.touchable;
        let shown = Bounds { left: left.max(0), top: top.max(0), right: right.min(width), bottom: bottom.min(height) };
        (shown.left < shown.right && shown.top < shown.bottom).then_some(shown)
    };
    match tree.windows.iter().filter(|window| window.kind == INPUT_METHOD).find_map(on_screen) {
        Some(shown) => KeyboardInfo::Visible { frame: geometry.rect(shown) },
        None => KeyboardInfo::Absent,
    }
}

/// Where a tap reaches each node and whether Android's gesture strip is all that blocks it, in the pixels of the screen and
/// in the order of `nodes`. Nowhere for one that takes none. A window takes a touch only where it says it does, and a toast
/// does nowhere: a tap on its text goes through to the app under it. No tap goes to where Android's own gestures start: it
/// starts Recents under the finger, and a busy device may never come back from that.
fn taps_and_gestures(tree: &Tree) -> (Vec<Option<(i32, i32)>>, Vec<bool>) {
    let screen = Bounds { left: 0, top: 0, right: tree.display.width, bottom: tree.display.height };
    let total: usize = tree.windows.iter().map(|window| window.nodes.len()).sum();
    let mut taps = Vec::with_capacity(total);
    let mut gestures = Vec::with_capacity(total);
    for window in back_to_front(tree) {
        let front = Front::of_touches(tree, window, true);
        let strip = front.gestures;
        for (at, node) in window.nodes.iter().enumerate() {
            let tap = front.tap(at, &screen).filter(|&point| contains(&window.touchable, point));
            let under_gesture = tap.is_none()
                && strip.is_some_and(|strip| node.bounds.bottom > strip.top)
                && front.tap_without_gestures(at, &screen).is_some_and(|point| contains(&window.touchable, point));
            taps.push(tap);
            gestures.push(under_gesture);
        }
    }
    (taps, gestures)
}

/// The notifications that show: the view of each, and its box.
pub fn notifications(tree: &Tree) -> impl Iterator<Item = (u32, Bounds)> + '_ {
    let rows = tree.windows.iter().flat_map(|window| &window.nodes).filter(|node| node.resource_id.as_deref() == Some(NOTIFICATION));
    rows.filter(|row| row.has(bits::VISIBLE)).map(|row| (row.view, row.bounds))
}

/// Where the app leaves a view clear, in the pixels of the screen: its center, or the middle of a part of it that the app
/// has nothing over, as a tap finds one. Also where the keyboard is over it. Nowhere when the app has something over all
/// of it.
pub fn clear_of_app(tree: &Tree, view: u32) -> Option<(i32, i32)> {
    let screen = Bounds { left: 0, top: 0, right: tree.display.width, bottom: tree.display.height };
    let place = |window: &Window| window.nodes.iter().position(|node| node.view == view);
    let (window, at) = tree.windows.iter().find_map(|window| Some((window, place(window)?)))?;
    Front::of(tree, window, holds_content, false).clear(at, &screen)
}

/// Whether something takes a touch at `point`, in pixels, that is meant for the node a snapshot lists as `index`: what a
/// tree says of a tap at its center, for another point of it. A view that never stops is touched ahead of where it was read.
/// The place in the list tells the node also where views have no name of their own, as in apksim.
pub fn is_covered_at(tree: &Tree, index: u32, point: (i32, i32)) -> bool {
    let mut at = index as usize;
    for window in back_to_front(tree) {
        if at < window.nodes.len() {
            return Front::of_touches(tree, window, false).covers_at(at, point);
        }
        at -= window.nodes.len();
    }
    false
}

fn encloses(outer: &Bounds, inner: &Bounds) -> bool {
    inner.left < inner.right
        && inner.top < inner.bottom
        && outer.left <= inner.left
        && outer.right >= inner.right
        && outer.top <= inner.top
        && outer.bottom >= inner.bottom
}

fn contains(bounds: &Bounds, (x, y): (i32, i32)) -> bool {
    (bounds.left..bounds.right).contains(&x) && (bounds.top..bounds.bottom).contains(&y)
}

fn overlaps(a: &Bounds, b: &Bounds) -> bool {
    a.left.max(b.left) < a.right.min(b.right) && a.top.max(b.top) < a.bottom.min(b.bottom)
}

fn center(Bounds { left, top, right, bottom }: &Bounds) -> (i32, i32) {
    let mid = |start: i32, end: i32| (i64::from(start) + (i64::from(end) - i64::from(start)) / 2) as i32;
    (mid(*left, *right), mid(*top, *bottom))
}

/// Whether a view acts on a tap or holds text of its own.
fn takes_touches(node: &Node) -> bool {
    node.has(bits::CLICKABLE | bits::LONG_CLICKABLE | bits::EDITABLE)
}

/// Whether a view blocks touches from reaching what lies under it. One that a screen reader stops at or that scrolls does so
/// as well as one that acts on a tap: a sheet that rests over a list is read out as one thing and presses nothing under it.
/// A Material sheet is none of these, since what holds it takes its touches, and all it says is how to expand or collapse it:
/// an action of its own. A wrapper that lets touches through offers none.
fn blocks_touches(node: &Node) -> bool {
    takes_touches(node) || node.has(bits::FOCUSABLE | bits::SCROLLABLE | bits::EXPANDED | bits::COLLAPSED) || !node.actions.is_empty()
}

/// The smallest side, in pixels, of a part of a view that a tap aims at.
const CLEAR_PART: i32 = 24;

/// The largest part of `bounds` beside everything `taken`, found by cutting off what is in its middle.
fn clear_part(mut bounds: Bounds, taken: &[&Bounds]) -> Option<Bounds> {
    let span = |start: i32, end: i32| i64::from(end) - i64::from(start);
    let is_large = |part: &Bounds| span(part.left, part.right) >= i64::from(CLEAR_PART) && span(part.top, part.bottom) >= i64::from(CLEAR_PART);
    if !is_large(&bounds) {
        return None;
    }
    while let Some(other) = taken.iter().find(|other| contains(other, center(&bounds))) {
        let parts = [
            Bounds { bottom: other.top, ..bounds },
            Bounds { top: other.bottom, ..bounds },
            Bounds { right: other.left, ..bounds },
            Bounds { left: other.right, ..bounds },
        ];
        bounds = parts.into_iter().filter(is_large).max_by_key(|part| span(part.left, part.right) as u64 * span(part.top, part.bottom) as u64)?;
    }
    Some(bounds)
}

/// Horizontal strips that narrow `Front` occlusion checks on large windows.
const Y_BANDS: usize = 32;

/// Minimum blocking views in a window before building a `Y_BANDS` strip index.
const Y_BAND_MIN_TOUCHED: usize = 16;

fn band_of(y: i32, height: i32) -> usize {
    if y <= 0 {
        return 0;
    }
    let y = i64::from(y);
    let h = i64::from(height);
    if y >= h {
        return Y_BANDS - 1;
    }
    ((y * Y_BANDS as i64) / h) as usize
}

/// What takes the touches meant for the views of a window: other windows, views of its own, and the gestures of Android.
struct Front<'a> {
    nodes: &'a [Node],
    parents: Vec<Option<usize>>,
    /// The non-empty views that block touches, each with its box, in DFS order.
    touched: Vec<(usize, Bounds)>,
    /// Optional Y-strip index of `touched` indices in strictly increasing DFS order per strip.
    bands: Option<(i32, [Vec<usize>; Y_BANDS])>,
    above: Vec<&'a Window>,
    gestures: Option<Bounds>,
}

impl<'a> Front<'a> {
    fn of(tree: &'a Tree, window: &'a Window, counts: fn(&Window) -> bool, indexed: bool) -> Self {
        let nodes = &window.nodes;
        let touched: Vec<(usize, Bounds)> = (0..)
            .zip(nodes)
            .filter(|(_, node)| blocks_touches(node) && node.has(bits::VISIBLE) && node.bounds.left < node.bounds.right && node.bounds.top < node.bounds.bottom)
            .map(|(at, node)| (at, node.bounds))
            .collect();
        let height = tree.display.height;
        let bands = (indexed && touched.len() >= Y_BAND_MIN_TOUCHED && height > 0).then(|| {
            let mut strips: [Vec<usize>; Y_BANDS] = std::array::from_fn(|_| Vec::new());
            for (idx, (_, bounds)) in touched.iter().enumerate() {
                let lo = band_of(bounds.top, height);
                let hi = band_of(bounds.bottom - 1, height);
                for strip in &mut strips[lo..=hi] {
                    strip.push(idx);
                }
            }
            (height, strips)
        });
        Self {
            nodes,
            parents: parents(nodes),
            touched,
            bands,
            above: tree.windows.iter().filter(|other| other.layer > window.layer && counts(other)).collect(),
            gestures: None,
        }
    }

    /// Everything that a touch may go to in place of the view it is meant for.
    fn of_touches(tree: &'a Tree, window: &'a Window, indexed: bool) -> Self {
        Self { gestures: tree.display.gestures(), ..Self::of(tree, window, |_| true, indexed) }
    }

    /// Where a tap reaches the node at `at`: its center, or the middle of a part of it that no view lies over, as the
    /// dimmed area beside an open drawer has.
    fn tap(&self, at: usize, screen: &Bounds) -> Option<(i32, i32)> {
        self.tap_with(at, screen, true)
    }

    fn tap_without_gestures(&self, at: usize, screen: &Bounds) -> Option<(i32, i32)> {
        self.tap_with(at, screen, false)
    }

    fn tap_with(&self, at: usize, screen: &Bounds, with_gestures: bool) -> Option<(i32, i32)> {
        let node = &self.nodes[at];
        let middle = center(&node.bounds);
        let is_shown = node.has(bits::VISIBLE) && node.has(bits::ENABLED) && contains(&node.bounds, middle) && contains(screen, middle);
        if is_shown { self.clear_with(at, screen, with_gestures) } else { None }
    }

    /// The center of the node at `at`, or the middle of a part of it on the screen, that nothing takes the touches of.
    fn clear(&self, at: usize, screen: &Bounds) -> Option<(i32, i32)> {
        self.clear_with(at, screen, true)
    }

    fn clear_with<'b>(&'b self, at: usize, screen: &Bounds, with_gestures: bool) -> Option<(i32, i32)> {
        let Self { nodes, parents, touched, bands, above, gestures } = self;
        let gestures = with_gestures.then_some(gestures.as_ref()).flatten();
        let node = &nodes[at];
        let middle = center(&node.bounds);
        let Bounds { left, top, right, bottom } = node.bounds;
        let mut shown = Bounds { left: left.max(0), top: top.max(0), right: right.min(screen.right), bottom: bottom.min(screen.bottom) };
        for ancestor in std::iter::successors(parents[at], |&parent| parents[parent]) {
            if nodes[ancestor].has(bits::SCROLLABLE) {
                let clip = nodes[ancestor].bounds;
                let next = Bounds {
                    left: shown.left.max(clip.left),
                    top: shown.top.max(clip.top),
                    right: shown.right.min(clip.right),
                    bottom: shown.bottom.min(clip.bottom),
                };
                if next.left < next.right && next.top < next.bottom {
                    shown = next;
                } else if nodes[ancestor].has(bits::MORE_BELOW) && node.bounds.top >= clip.bottom
                    || nodes[ancestor].has(bits::MORE_ABOVE) && node.bounds.bottom <= clip.top
                {
                    return None;
                }
            }
        }
        let aim = if contains(&shown, middle) { middle } else { center(&shown) };
        match self.cover_at_with(at, aim, with_gestures) {
            None => return Some(aim),
            Some(Cover::Window) => return None,
            Some(Cover::Bounds(cover)) if encloses(cover, &shown) => return None,
            Some(Cover::Bounds(_)) => {}
        }
        let under_window = |point: (i32, i32)| above.iter().any(|other| contains(&other.touchable, point));
        if gestures.is_some_and(|strip| encloses(strip, &shown)) {
            return None;
        }
        let shown_center = center(&shown);
        // A part that is off the screen has no area to overlap, and a view can still hold its center.
        let is_near = |bounds: &Bounds| overlaps(bounds, &shown) || contains(bounds, shown_center);
        let mut over: Vec<&'b Bounds> = Vec::new();
        let mut add = |(other, bounds): &'b (usize, Bounds)| -> bool {
            if is_near(bounds) && is_drawn_over(*other, at, nodes, parents) {
                if encloses(bounds, &shown) {
                    return false;
                }
                over.push(bounds);
            }
            true
        };
        let mut scan_all = false;
        match bands {
            Some((height, strips)) => {
                let (lo, hi) = if shown.top < shown.bottom {
                    (band_of(shown.top, *height), band_of(shown.bottom - 1, *height))
                } else {
                    let b = band_of(shown_center.1, *height);
                    (b, b)
                };
                if lo == hi {
                    for &idx in &strips[lo] {
                        if !add(&touched[idx]) {
                            return None;
                        }
                    }
                } else if strips[lo..=hi].iter().map(Vec::len).sum::<usize>() >= touched.len() {
                    scan_all = true;
                } else {
                    let mut indices: Vec<usize> = strips[lo..=hi].iter().flat_map(|strip| strip.iter().copied()).collect();
                    indices.sort_unstable();
                    indices.dedup();
                    for idx in indices {
                        if !add(&touched[idx]) {
                            return None;
                        }
                    }
                }
            }
            None => scan_all = true,
        }
        if scan_all {
            for entry in touched {
                if !add(entry) {
                    return None;
                }
            }
        }
        if let Some(strip) = gestures {
            over.push(strip);
        }
        Some(center(&clear_part(shown, &over)?)).filter(|beside| !under_window(*beside))
    }
}

fn parents(nodes: &[Node]) -> Vec<Option<usize>> {
    let mut path: Vec<usize> = Vec::new();
    nodes
        .iter()
        .enumerate()
        .map(|(at, node)| {
            path.truncate(node.depth as usize);
            let parent = path.last().copied();
            path.push(at);
            parent
        })
        .collect()
}

/// Whether node `a` is drawn over node `b`: of the two branches they are on, `a`'s comes later. A node and its own child
/// are one thing to a finger.
fn is_drawn_over(a: usize, b: usize, nodes: &[Node], parents: &[Option<usize>]) -> bool {
    let (mut a, mut b) = (a, b);
    while nodes[a].depth > nodes[b].depth {
        let Some(parent) = parents[a] else { return false };
        a = parent;
    }
    while nodes[b].depth > nodes[a].depth {
        let Some(parent) = parents[b] else { return false };
        b = parent;
    }
    if a == b {
        return false;
    }
    while parents[a] != parents[b] {
        let (Some(up_a), Some(up_b)) = (parents[a], parents[b]) else { return false };
        (a, b) = (up_a, up_b);
    }
    nodes[a].drawing_order > nodes[b].drawing_order
}

enum Cover<'a> {
    Window,
    Bounds(&'a Bounds),
}

impl Front<'_> {
    /// Whether another window, a view drawn over the node at `at`, or a gesture of Android takes a touch at `point`.
    fn covers_at(&self, at: usize, point: (i32, i32)) -> bool {
        self.cover_at_with(at, point, true).is_some()
    }

    fn cover_at_with(&self, at: usize, point: (i32, i32), with_gestures: bool) -> Option<Cover<'_>> {
        let Self { nodes, parents, touched, bands, above, gestures } = self;
        if above.iter().any(|other| contains(&other.touchable, point)) {
            return Some(Cover::Window);
        }
        if with_gestures && let Some(strip) = gestures.as_ref().filter(|strip| contains(strip, point)) {
            return Some(Cover::Bounds(strip));
        }
        match bands {
            Some((height, strips)) => strips[band_of(point.1, *height)].iter().find_map(|&idx| {
                let (other, bounds) = &touched[idx];
                (contains(bounds, point) && is_drawn_over(*other, at, nodes, parents)).then_some(Cover::Bounds(bounds))
            }),
            None => touched
                .iter()
                .find_map(|(other, bounds)| (contains(bounds, point) && is_drawn_over(*other, at, nodes, parents)).then_some(Cover::Bounds(bounds))),
        }
    }
}

/// Whether the engine names a node by what is in it, which are the roles in its `NAMED_BY_CONTENT`.
fn is_named_by_content(node: &RawNode) -> bool {
    const CONTROLS: [&str; 8] = ["Button", "CheckBox", "Switch", "SwitchCompat", "SwitchMaterial", "Spinner", "TabView", "BottomNavigationItemView"];
    const IN_WORDS: [&str; 8] = ["checkbox", "combo box", "link", "link visited", "menu item", "radio button", "switch", "tab"];
    let is_empty = |text: &Option<String>| text.as_deref().unwrap_or_default().is_empty();
    let words = node.role_description.as_deref().unwrap_or_default();
    is_empty(&node.label)
        && is_empty(&node.content_description)
        && (IN_WORDS.iter().any(|role| words.eq_ignore_ascii_case(role)) || CONTROLS.iter().any(|control| node.role.ends_with(control)))
}

/// Keeps what a user can act on, each under the nearest ancestor that was kept, and what is shown in a control named by it.
fn interactive<'a>(nodes: impl Iterator<Item = (RawNode, &'a Node)>) -> Vec<RawNode> {
    let acts = bits::CLICKABLE | bits::LONG_CLICKABLE | bits::EDITABLE | bits::CHECKABLE | bits::SCROLLABLE | bits::FOCUSABLE | bits::SELECTED;
    let mut kept: Vec<RawNode> = Vec::new();
    // The depths, before and after, of the kept ancestors.
    let mut path: Vec<(u32, u32)> = Vec::new();
    // The depth of the control whose content is kept.
    let mut named: Option<u32> = None;
    // The depth of a hidden part of that control, which gives nothing to the name.
    let mut hidden: Option<u32> = None;
    for (mut node, source) in nodes {
        named = named.filter(|depth| *depth < node.depth);
        hidden = hidden.filter(|depth| *depth < node.depth).or_else(|| (named.is_some() && node.invisible).then_some(node.depth));
        while path.last().is_some_and(|(depth, _)| *depth >= node.depth) {
            path.pop();
        }
        if (named.is_none() || hidden.is_some()) && !source.has(acts) && source.actions.is_empty() {
            continue;
        }
        if named.is_none() && is_named_by_content(&node) {
            named = Some(node.depth);
        }
        let depth = path.last().map_or(0, |(_, depth)| depth + 1);
        path.push((node.depth, depth));
        node.depth = depth;
        kept.push(node);
    }
    kept
}

/// What tells an alert from the next one in its place, whose buttons can be the same.
#[derive(Debug, PartialEq, Eq)]
pub struct Prompt {
    window: i32,
    package: Option<String>,
    /// Its title and its message, which a system window uses again for the next question.
    asks: Vec<String>,
}

/// The alert around one of its buttons, which a snapshot of the tree lists as `index`.
pub fn prompt_around(tree: &Tree, index: u32) -> Option<Prompt> {
    /// The names Android, AppCompat, and the permission prompts give what an alert says.
    const SAYS: [&str; 4] = ["alertTitle", "message", "permission_message", "detail_message"];
    let mut at = index as usize;
    let window = back_to_front(tree).into_iter().find(|window| {
        let is_in = at < window.nodes.len();
        at = at.saturating_sub(window.nodes.len());
        is_in
    })?;
    let says = |node: &&Node| node.resource_id.as_deref().and_then(|id| id.split_once(":id/")).is_some_and(|(_, name)| SAYS.contains(&name));
    let asks = window.nodes.iter().filter(says).filter_map(|node| node.text.clone()).collect();
    Some(Prompt { window: window.id, package: package(window).map(str::to_owned), asks })
}

/// The button of the alert that is up, best first: a permission prompt, a crash dialog, or an app's own `AlertDialog`.
/// A dialog with one button has it for both answers.
pub fn alert_button(nodes: &[RawNode], action: AlertAction) -> Option<&RawNode> {
    let shown = || nodes.iter().filter(|node| !node.invisible && node.enabled && !node.rect.is_empty());
    let with_id = |id: &str| shown().find(|node| node.identifier.as_deref() == Some(id));
    // The part of an id in a prompt's own window, after the package that asks.
    let prompt_id =
        |node: &RawNode| node.identifier.as_deref()?.split_once(":id/").filter(|(package, _)| PROMPTS.contains(package)).map(|(_, name)| name.to_owned());
    const ANSWERS: [&str; 4] = ["permission_allow", "permission_deny", "permission_dont_allow", "permission_no_upgrade"];
    if shown().any(|node| prompt_id(node).is_some_and(|name| ANSWERS.iter().any(|answer| name.starts_with(answer)))) {
        let names: &[&str] = match action {
            AlertAction::Accept => &[
                "permission_allow_all",
                "permission_allow_foreground_only",
                "permission_allow",
                "permission_allow_always",
                "permission_allow_selected",
                "permission_allow_one_time",
            ],
            AlertAction::Dismiss => &[
                "permission_deny",
                "permission_deny_and_dont_ask_again",
                "permission_deny_dont_ask_again",
                "permission_dont_allow_more_selected",
                "permission_no_upgrade",
                "permission_no_upgrade_and_dont_ask_again",
                "permission_no_upgrade_one_time",
                "permission_no_upgrade_one_time_and_dont_ask_again",
            ],
        };
        return names.iter().find_map(|name| shown().find(|node| prompt_id(node).is_some_and(|id| id == *name || id.strip_suffix("_button") == Some(name))));
    }
    let ids: &[&str] = match action {
        AlertAction::Accept => &["android:id/aerr_wait", "android:id/aerr_restart", "android:id/aerr_close", "android:id/button1"],
        AlertAction::Dismiss => &["android:id/aerr_close", "android:id/button2", "android:id/button3"],
    };
    ids.iter().find_map(|id| with_id(id)).or_else(|| {
        let mut buttons = ["android:id/button1", "android:id/button2", "android:id/button3"].iter().filter_map(|id| with_id(id));
        buttons.next().filter(|_| buttons.next().is_none())
    })
}

#[cfg(test)]
mod tests;
