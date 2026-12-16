use super::{MAX_NODES, Request, Walk, content_name, expanded, inner_clip, level_of, missed, outside, selected, shown_value, undrawn_row};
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
    assert_eq!(shown_value("heading", Some(&level), false), None);
    assert_eq!(level_of(Some(level.clone())), Some(2));
    assert_eq!(shown_value("heading", Some(&ax::Value::Text("Settings".into())), false).as_deref(), Some("Settings"));
    assert_eq!(shown_value("statictext", Some(&level), false).as_deref(), Some("2"));
    assert_eq!(shown_value("slider", Some(&level), false).as_deref(), Some("2"));
    // A Chromium page's 32-bit value shows as the page holds it; a native one as it reads, and a whole one as before.
    let tint = ax::Value::Number(f64::from(0.7_f32));
    assert_eq!(shown_value("slider", Some(&tint), true).as_deref(), Some("0.7"));
    assert_eq!(shown_value("slider", Some(&tint), false).as_deref(), Some("0.699999988079071"));
    assert_eq!(shown_value("slider", Some(&level), true).as_deref(), Some("2"));
    assert_eq!(shown_value("incrementor", Some(&ax::Value::Number(0.3)), true).as_deref(), Some("0.3"));
    assert_eq!(shown_value("heading", None, false), None);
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
fn counts_only_a_stall_as_a_hole_in_the_read() {
    assert!(missed(ax::AX_CANNOT_COMPLETE));
    for error in [ax::AX_INVALID_ELEMENT, ax::AX_NO_VALUE, ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_FAILURE, ax::AX_NOT_IMPLEMENTED] {
        assert!(!missed(error), "{error}");
    }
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
