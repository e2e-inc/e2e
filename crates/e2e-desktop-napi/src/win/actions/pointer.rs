//! The real pointer: a double click or a hover on a control, and a tap, double tap, secondary tap, or hover at a point,
//! which must still be the target window's when each click goes.

use super::*;

/// The real pointer at the center of a control: a double click or a hover, which no pattern stands for.
pub(super) fn pointer_on(entry: &Entry, kind: Pointer, guard: &Guard) -> Outcome<()> {
    let (x, y) =
        bounds(&entry.element).map(|rect| rect.center()).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the control has no place on screen"))?;
    let target = PointTarget { pid: entry.pid, window: entry.window, sheet: Sheet::None, content: false };
    point(x, y, kind, guard, Some(target))
}

/// Physical pointer input at a point on screen. With `target`, the window the point was taken in is brought forward
/// first, and no click goes once another window covers the point.
pub fn pointer_at(x: f64, y: f64, kind: &str, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    point(x, y, Pointer::parse(kind)?, &guard, target)
}

fn point(x: f64, y: f64, kind: Pointer, guard: &Guard, target: Option<PointTarget>) -> Outcome<()> {
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("point")?;
            bring_forward(hwnd, guard)?;
            // Windows reports the window in front before it shows above the window that was there: the point is given
            // a moment to become its own before the check below refuses it.
            until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || over(x, y, &target, hwnd).is_ok());
            Some((target, hwnd))
        }
        None => None,
    };
    // The point must still be the target window's, and the run still going, when the pointer moves there; and, when
    // each click goes, the pointer still there, since the user may have moved it. The move reached the app, so a
    // click that fails after it fails as delivered.
    let still = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        guard.go("point")
    };
    still()?;
    input::move_to(x, y)?;
    let ready = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        input::cursor_at(x, y)?;
        guard.go("point")
    };
    input::click(kind, &ready).map_err(Failure::delivered)
}

/// Fails, sending nothing, unless the window under a point is the target's (`over`); and, for a point on content with no
/// ref, unless no control is under it, read or not.
fn covered(x: f64, y: f64, kind: Pointer, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    // UI Automation can wait on the app, so the window under the point is read after it.
    if target.content && kind != Pointer::Hover && control_at(x, y)? {
        return Err(Failure::refused(codes::ACTION_FAILED, "a control is now under the point"));
    }
    over(x, y, target, hwnd)
}

/// Fails, sending nothing, unless the window under a point is the target's: the window itself, one it owns, or a popup
/// that shows over it.
fn over(x: f64, y: f64, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    let under = unsafe { WindowFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) };
    let root = window_list::root(under);
    // A popup of the app takes the click only when it shows over this window, as the snapshot the point came from
    // read it, even when this window owns it: one over another window of the app is no part of this one.
    let ours = root == hwnd
        || if window_list::transient(root) {
            window_list::owner_pid(root) == target.pid && window_list::popup_of(root, hwnd)
        } else {
            window_list::root_owner(root) == hwnd
        };
    if !ours {
        return Err(Failure::refused(codes::ACTION_FAILED, "another window is over the point"));
    }
    Ok(())
}

/// Whether the element under a point may take a press of its own: it offers Invoke, Toggle, SelectionItem, or
/// ExpandCollapse, whatever its role, or its control type is one a click acts on (`PRESSED_TYPES`). This is wider than
/// the controls the snapshot gives a ref for a press, on purpose: a click this lets through could press one. An element
/// that cannot be read may be one, so it fails, as on macOS.
fn control_at(x: f64, y: f64) -> Outcome<bool> {
    let unread = |error: windows::core::Error| {
        if uia::stalled(error.code()) {
            hang::unresponsive("the app did not answer what is under the point, so no click was sent")
        } else {
            Failure::refused(codes::ACTION_FAILED, format!("what is under the point could not be read, so no click was sent: {}", error.message()))
        }
    };
    let automation = uia::automation()?;
    let element = unsafe { automation.ElementFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) }.map_err(unread)?;
    let flag = |property| uia::current(&element, property).map(|value| value.boolean().unwrap_or(false)).map_err(unread);
    for property in [
        UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsTogglePatternAvailablePropertyId,
        UIA_IsSelectionItemPatternAvailablePropertyId,
        UIA_IsExpandCollapsePatternAvailablePropertyId,
    ] {
        if flag(property)? {
            return Ok(true);
        }
    }
    // A control UI Automation's proxies serve may offer none of those patterns: a Windows Forms combo box offers no
    // ExpandCollapse, yet a click on it opens its list. Its type names it a control all the same.
    let control_type = uia::current(&element, UIA_ControlTypePropertyId).map_err(unread)?.int();
    Ok(control_type.is_some_and(|control_type| PRESSED_TYPES.iter().any(|pressed| pressed.0 == control_type)))
}

/// The control types a click acts on, whatever patterns the control offers.
const PRESSED_TYPES: [UIA_CONTROLTYPE_ID; 13] = [
    UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId,
    UIA_EditControlTypeId,
    UIA_HyperlinkControlTypeId,
    UIA_ListItemControlTypeId,
    UIA_MenuItemControlTypeId,
    UIA_RadioButtonControlTypeId,
    UIA_SliderControlTypeId,
    UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId,
    UIA_TabItemControlTypeId,
    UIA_TreeItemControlTypeId,
];
