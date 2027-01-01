//! Converting `x86sim` accessibility snapshots (`snapshot --json --all`) into `RawSnapshot` / `RawNode`.

use crate::types::{Checked, CoordinateUnit, KeyboardInfo, Orientation, Point, RawNode, RawSnapshot, Rect, SnapshotParams, ViewportSize};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct X86Snapshot {
    #[serde(default)]
    pub screen: [f64; 2],
    #[serde(default)]
    pub front: Vec<String>,
    #[serde(default)]
    pub rot: Option<i32>,
    #[serde(default)]
    pub locked: Option<bool>,
    #[serde(default)]
    pub overlay: bool,
    #[serde(default)]
    pub elements: Vec<X86Element>,
}

#[derive(Debug, Deserialize)]
pub struct X86Element {
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub frame: [f64; 4],
    #[serde(default)]
    pub hit: Option<[f64; 2]>,
    #[serde(default)]
    pub app: String,
    #[serde(default)]
    pub layer: String,
    #[serde(default)]
    pub window: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub selected: Option<bool>,
    #[serde(default)]
    pub focused: Option<bool>,
    #[serde(default)]
    pub covered: Option<bool>,
    #[serde(default)]
    pub offscreen: Option<bool>,
    #[serde(default)]
    pub ocr: Option<bool>,
}

/// Converted snapshot plus per-node metadata (`hit` point and `layer`) kept for actions like tap and alert handling.
pub struct ConvertedSnapshot {
    pub raw: RawSnapshot,
    pub overlay: bool,
    pub hit_points: Vec<Option<Point>>,
    pub layers: Vec<String>,
}

pub fn orientation_from_rot(rot: Option<i32>) -> Orientation {
    match rot.unwrap_or(0).rem_euclid(360) {
        90 => Orientation::LandscapeRight,
        180 => Orientation::PortraitUpsideDown,
        270 => Orientation::LandscapeLeft,
        _ => Orientation::Portrait,
    }
}

pub fn convert(snap: X86Snapshot, scale: f64, params: &SnapshotParams, capture_ms: f64) -> ConvertedSnapshot {
    let viewport = ViewportSize { width: snap.screen[0], height: snap.screen[1] };
    let orientation = orientation_from_rot(snap.rot);
    let front_app = snap.front.first().cloned();
    let overlay = snap.overlay;
    let mut nodes = Vec::with_capacity(snap.elements.len());
    let mut hit_points = Vec::with_capacity(snap.elements.len());
    let mut layers = Vec::with_capacity(snap.elements.len());
    let mut keyboard_rect: Option<Rect> = None;

    for el in snap.elements {
        // OCR lines are pixel text fallbacks, not accessibility elements.
        if el.ocr == Some(true) {
            continue;
        }
        let rect = Rect { x: el.frame[0], y: el.frame[1], width: el.frame[2], height: el.frame[3] };
        let offscreen = el.offscreen.unwrap_or(false);
        let on_screen = !rect.is_empty() && rect.overlaps(&viewport.rect());
        let on_keyboard = is_keyboard(&el);
        if on_keyboard && !offscreen && on_screen {
            keyboard_rect = Some(match keyboard_rect {
                Some(current) => current.union(&rect),
                None => rect,
            });
        }

        let mut mapped = map_role(&el.role);
        // x86sim's simax labels native UITextField password fields as `textfield` whose value is bullet-masked.
        if !mapped.secure && mapped.editable == Some(true) && looks_masked(el.value.as_deref()) {
            mapped.role = "SecureTextField";
            mapped.secure = true;
        }

        let enabled = el.enabled.unwrap_or(true);
        let focused = el.focused.unwrap_or(false);
        let covered = el.covered.unwrap_or(false);
        let hittable = enabled && !offscreen && !covered && on_screen;

        let checked = if mapped.checkable { parse_checked(el.value.as_deref()) } else { None };
        let value = if mapped.secure { None } else { non_empty(el.value) };
        let label = non_empty(el.label);
        let identifier = non_empty(el.id);

        if params.interactive_only && !keep_interactive(&mapped, focused, on_keyboard) {
            continue;
        }

        let bundle_id = if !el.app.is_empty() && front_app.as_deref() != Some(el.app.as_str()) { Some(el.app.clone()) } else { None };

        let index = nodes.len() as u32;
        let node = RawNode {
            index,
            depth: 0,
            role: mapped.role.to_owned(),
            subrole: None,
            role_description: None,
            label,
            content_description: None,
            value,
            identifier,
            placeholder: None,
            rect,
            enabled,
            selected: el.selected.unwrap_or(false),
            checked,
            expanded: None,
            focused,
            secure: mapped.secure,
            editable: mapped.editable,
            hint_showing: false,
            heading: mapped.heading,
            scrollable: mapped.scrollable,
            overflows: false,
            hidden_above: false,
            hidden_below: false,
            hittable,
            under_gestures: false,
            touchable: None,
            invisible: offscreen,
            actions: Vec::new(),
            view_id: None,
            window_id: el.window,
            window_title: None,
            bundle_id,
            behind: false,
            on_keyboard,
        };
        let hit = el.hit.map(|[x, y]| Point { x, y });
        nodes.push(node);
        hit_points.push(hit);
        layers.push(el.layer);
    }

    let keyboard = match keyboard_rect {
        Some(frame) => KeyboardInfo::Visible { frame },
        None => KeyboardInfo::Absent,
    };

    let raw = RawSnapshot {
        nodes,
        hidden_secure: None,
        viewport,
        scale,
        unit: CoordinateUnit::Pt,
        orientation,
        app_name: None,
        app_bundle_id: front_app,
        keyboard,
        gesture_top: None,
        truncated: false,
        warnings: Vec::new(),
        capture_ms,
    };

    ConvertedSnapshot { raw, overlay, hit_points, layers }
}

struct MappedRole {
    role: &'static str,
    editable: Option<bool>,
    secure: bool,
    heading: bool,
    checkable: bool,
    scrollable: bool,
    interactive: bool,
}

fn map_role(role: &str) -> MappedRole {
    let base = MappedRole { role: "Other", editable: None, secure: false, heading: false, checkable: false, scrollable: false, interactive: false };
    match role.to_ascii_lowercase().as_str() {
        "button" => MappedRole { role: "Button", interactive: true, ..base },
        "icon" => MappedRole { role: "Icon", interactive: true, ..base },
        "link" => MappedRole { role: "Link", interactive: true, ..base },
        "tab" => MappedRole { role: "Tab", interactive: true, ..base },
        "tabbar" | "tablist" => MappedRole { role: "TabBar", ..base },
        "menuitem" => MappedRole { role: "MenuItem", interactive: true, ..base },
        "textfield" | "textbox" => MappedRole { role: "TextField", editable: Some(true), interactive: true, ..base },
        "searchfield" | "searchbox" => MappedRole { role: "SearchField", editable: Some(true), interactive: true, ..base },
        "securefield" | "securetextfield" | "password" => MappedRole { role: "SecureTextField", editable: Some(true), secure: true, interactive: true, ..base },
        "textview" => MappedRole { role: "TextView", editable: Some(true), interactive: true, ..base },
        "switch" | "toggle" => MappedRole { role: "Switch", checkable: true, interactive: true, ..base },
        "checkbox" => MappedRole { role: "CheckBox", checkable: true, interactive: true, ..base },
        "radio" => MappedRole { role: "RadioButton", checkable: true, interactive: true, ..base },
        "adjustable" | "slider" => MappedRole { role: "Slider", interactive: true, ..base },
        "stepper" | "spinbutton" => MappedRole { role: "Stepper", interactive: true, ..base },
        "combobox" => MappedRole { role: "ComboBox", interactive: true, ..base },
        "heading" => MappedRole { role: "StaticText", heading: true, ..base },
        "text" | "statictext" => MappedRole { role: "StaticText", ..base },
        "image" => MappedRole { role: "Image", ..base },
        "cell" | "listitem" => MappedRole { role: "Cell", interactive: true, ..base },
        "table" | "list" => MappedRole { role: "Table", scrollable: true, ..base },
        "scrollview" | "scroll" => MappedRole { role: "ScrollView", scrollable: true, ..base },
        "key" => MappedRole { role: "Key", interactive: true, ..base },
        "keyboard" => MappedRole { role: "Keyboard", ..base },
        "alert" => MappedRole { role: "Alert", ..base },
        "sheet" | "dialog" => MappedRole { role: "Sheet", ..base },
        "webview" => MappedRole { role: "WebView", ..base },
        _ => base,
    }
}

/// Keeps disabled controls, focused views, and scroll containers just like `ios_sim`.
fn keep_interactive(mapped: &MappedRole, focused: bool, on_keyboard: bool) -> bool {
    mapped.interactive || mapped.scrollable || focused || on_keyboard
}

fn looks_masked(value: Option<&str>) -> bool {
    let Some(raw) = value.map(str::trim).filter(|s| !s.is_empty()) else { return false };
    raw.chars().all(|c| matches!(c, '\u{2022}' | '\u{25cf}' | '*'))
}

fn is_keyboard(el: &X86Element) -> bool {
    if el.app == "com.apple.InputUI" {
        return true;
    }
    if matches!(el.role.to_ascii_lowercase().as_str(), "key" | "keyboard") {
        return true;
    }
    el.window.as_deref().is_some_and(|window| window.contains("Keyboard") || window == "UIRemoteKeyboardWindow")
}

fn parse_checked(value: Option<&str>) -> Option<Checked> {
    let raw = value?.trim().to_ascii_lowercase();
    match raw.as_str() {
        "1" | "on" | "true" | "checked" | "selected" => Some(Checked::State(true)),
        "0" | "off" | "false" | "unchecked" => Some(Checked::State(false)),
        _ => None,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.is_empty())
}
