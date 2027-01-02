use super::*;

const PHONE: Display = Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0, gesture_strip: 0 };
const WHOLE: Bounds = Bounds { left: 0, top: 0, right: 1080, bottom: 2400 };
const SHOWN: u32 = bits::VISIBLE | bits::ENABLED;

fn node(depth: u32, bits: u32, [left, top, right, bottom]: [i32; 4]) -> Node {
    Node { depth, bits: bits | SHOWN, bounds: Bounds { left, top, right, bottom }, class: Some("android.widget.TextView".into()), ..Node::default() }
}

fn window(kind: u8, layer: i32, package: &str, bounds: Bounds, mut nodes: Vec<Node>) -> Window {
    nodes.iter_mut().for_each(|node| node.package = Some(package.into()));
    Window { id: layer, kind, active: false, layer, bounds, touchable: bounds, title: None, nodes }
}

fn tree(windows: Vec<Window>) -> Tree {
    Tree { display: PHONE, quiet_ms: None, unseen_ms: None, windows }
}

fn read(tree: &Tree, interactive_only: bool) -> RawSnapshot {
    let geometry = Geometry::new(tree.display, AndroidCoordinates::Dp);
    snapshot(tree, &geometry, &SnapshotParams { interactive_only }, &HashMap::new())
}

#[test]
fn dp_divide_by_the_density_and_px_stay() {
    let (dp, px) = (Geometry::new(PHONE, AndroidCoordinates::Dp), Geometry::new(PHONE, AndroidCoordinates::Px));
    let bounds = Bounds { left: 105, top: 210, right: 315, bottom: 1260 };
    assert_eq!((dp.scale(), dp.unit(), dp.rect(bounds)), (2.625, CoordinateUnit::Dp, Rect { x: 40.0, y: 80.0, width: 80.0, height: 400.0 }));
    assert_eq!((px.scale(), px.unit(), px.rect(bounds)), (1.0, CoordinateUnit::Px, Rect { x: 105.0, y: 210.0, width: 210.0, height: 1050.0 }));
    assert_eq!(dp.pixels(Point { x: 40.0, y: 80.0 }), Point { x: 105.0, y: 210.0 });
}

#[test]
fn non_positive_density_dpi_falls_back_to_unit_scale() {
    for density_dpi in [0, -160] {
        let geometry = Geometry::new(Display { density_dpi, ..PHONE }, AndroidCoordinates::Dp);
        assert_eq!(geometry.scale(), 1.0);
        assert_eq!(geometry.viewport(), ViewportSize { width: 1080.0, height: 2400.0 });
        assert_eq!(geometry.rect(Bounds { left: 10, top: 20, right: 110, bottom: 220 }), Rect { x: 10.0, y: 20.0, width: 100.0, height: 200.0 });
    }
}

#[test]
fn a_row_that_is_scrolled_out_of_its_list_has_no_height_on_either_side() {
    let px = Geometry::new(PHONE, AndroidCoordinates::Px);
    let row = |top, bottom| px.rect(Bounds { left: 0, top, right: 1080, bottom });
    // The list shows from 210 to 1260, and cuts off the end of a row alone.
    assert_eq!(row(210, 105), Rect { x: 0.0, y: 210.0, width: 1080.0, height: 0.0 }, "above");
    assert_eq!(row(1500, 1260), Rect { x: 0.0, y: 1500.0, width: 1080.0, height: 0.0 }, "below");
}

#[test]
fn extreme_i32_bounds_do_not_overflow_geometry_or_hit_testing() {
    let px = Geometry::new(PHONE, AndroidCoordinates::Px);
    let huge = Bounds { left: -10, top: 0, right: i32::MAX, bottom: 100 };
    assert_eq!(px.rect(huge), Rect { x: -10.0, y: 0.0, width: f64::from(i32::MAX) + 10.0, height: 100.0 });
    assert_eq!(center(&huge), (1_073_741_818, 50));
    assert_eq!(center(&Bounds { left: i32::MIN, top: i32::MIN, right: i32::MAX, bottom: i32::MAX }), (-1, -1));

    let cover = Bounds { left: 1_073_741_000, top: 0, right: 1_073_742_000, bottom: 100 };
    let clear = clear_part(huge, &[&cover]).expect("half of the wide box remains clear");
    assert!(clear.left >= huge.left && clear.right <= huge.right && !contains(&cover, center(&clear)));

    let wide_cover = Bounds { left: -100, top: -100, right: 100, bottom: 100 };
    let full = Bounds { left: i32::MIN, top: i32::MIN, right: i32::MAX, bottom: i32::MAX };
    assert!(clear_part(full, &[&wide_cover]).is_some());

    let nodes = vec![node(0, 0, [0, 0, 1080, 2400]), node(1, bits::CLICKABLE, [-10, 0, i32::MAX, 100])];
    let snap = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)]), false);
    assert_eq!(snap.nodes.len(), 2);
    assert!(snap.nodes[1].rect.width.is_finite() && snap.nodes[1].rect.width > 0.0);
}

#[test]
fn a_rotation_and_its_orientation_undo_each_other_on_phones_and_tablets() {
    for (width, height) in [(1080, 2400), (2560, 1600)] {
        for rotation in 0..4 {
            let (width, height) = if rotation % 2 == 0 { (width, height) } else { (height, width) };
            let geometry = Geometry::new(Display { width, height, density_dpi: 420, rotation, gesture_strip: 0 }, AndroidCoordinates::Dp);
            let upright = matches!(geometry.orientation(), Orientation::Portrait | Orientation::PortraitUpsideDown);
            assert_eq!(upright, height > width, "{width}x{height} at {rotation}");
            assert_eq!(geometry.rotation_for(geometry.orientation()), rotation as usize, "{width}x{height} at {rotation}");
        }
    }
}

#[test]
fn a_prompt_over_an_app_does_not_take_its_place() {
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400])]);
    for package in ["com.android.permissioncontroller", "com.android.intentresolver"] {
        let mut prompt = window(APPLICATION, 2, package, WHOLE, vec![node(0, 0, [0, 900, 1080, 1500])]);
        prompt.active = true;
        let both = read(&tree(vec![prompt.clone(), app.clone()]), false);
        assert_eq!(both.app_bundle_id.as_deref(), Some("dev.app"));
        let owners: Vec<_> = both.nodes.iter().map(|node| node.bundle_id.as_deref()).collect();
        assert_eq!(owners, [None, Some(package)], "the app's window comes first and needs no name");
        assert_eq!(read(&tree(vec![prompt]), false).app_bundle_id.as_deref(), Some(package));
    }
}

/// A sheet that rests over the last row of a list takes no click, and a screen reader stops at it. The panel of an open
/// drawer scrolls, and lies over all but a strip of the dimmed area that closes the drawer.
#[test]
fn a_tap_goes_beside_what_lies_over_the_middle_of_a_view() {
    let drawn = |order: u16, bits: u32, bounds: [i32; 4]| Node { drawing_order: order, ..node(1, bits, bounds) };
    let one = |nodes: Vec<Node>| tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, [vec![node(0, 0, [0, 0, 1080, 2400])], nodes].concat())]);
    let hittable = |tree: &Tree| read(tree, false).nodes.iter().map(|node| node.hittable).collect::<Vec<_>>();
    let sheet = one(vec![drawn(1, bits::CLICKABLE, [0, 2160, 1080, 2400]), drawn(2, bits::FOCUSABLE, [0, 2110, 1080, 2400])]);
    assert_eq!(hittable(&sheet), [true, false, true], "the row under the sheet takes no tap");
    let dimmed = Node { view: 7, ..drawn(1, bits::CLICKABLE, [0, 0, 1080, 2400]) };
    let drawer = one(vec![dimmed, drawn(2, bits::SCROLLABLE, [0, 0, 908, 2400])]);
    assert_eq!(hittable(&drawer), [true, true, true]);
    let beside = |tree: &Tree| shown_beside(tree, &Geometry::new(tree.display, AndroidCoordinates::Dp)).1;
    assert_eq!(beside(&drawer), [None, Some((994, 1200)), None]);
    assert_eq!(beside(&sheet), [None, None, None], "a view that nothing lies over takes the tap at its center, and one under a sheet takes none");

    let mut with_button = drawer.clone();
    with_button.windows[0].nodes.push(drawn(3, bits::CLICKABLE, [908, 1000, 1080, 1500]));
    assert_eq!(beside(&with_button)[1], Some((994, 500)), "a button that is not over the middle still takes its part");
    let mut with_row = drawer.clone();
    with_row.windows[0].nodes[1].bounds.bottom = 2000;
    with_row.windows[0].nodes.push(drawn(3, bits::CLICKABLE, [0, 2000, 1080, 2400]));
    assert_eq!(beside(&with_row)[1], Some((994, 1000)), "a row that ends where the view starts takes none of it");
    for bit in [bits::ENABLED, bits::VISIBLE] {
        let mut without = drawer.clone();
        without.windows[0].nodes[1].bits &= !bit;
        let (nodes, beside) = shown_beside(&without, &Geometry::new(without.display, AndroidCoordinates::Dp));
        let tapped: Vec<_> = nodes.iter().zip(beside).filter(|(node, _)| node.view_id == Some(7)).map(|(node, beside)| (node.hittable, beside)).collect();
        let listed = if bit == bits::ENABLED { vec![(false, None)] } else { Vec::new() };
        assert_eq!(tapped, listed, "a view that is disabled or hidden takes no tap beside the drawer either");
    }
}

/// `BottomSheetBehavior` takes the touches of its sheet, which is a plain layout with the custom action "Expand". A wrapper
/// of the same box that only places a button, as `pointerEvents="box-none"` does in React Native, has no action.
#[test]
fn a_resting_material_sheet_takes_the_taps_meant_for_what_is_under_it() {
    let drawn = |order: u16, bits: u32, bounds: [i32; 4]| Node { drawing_order: order, ..node(1, bits, bounds) };
    let button = drawn(1, bits::CLICKABLE, [300, 2200, 780, 2300]);
    let over = |actions: Vec<String>| {
        let sheet = Node { actions, ..drawn(2, 0, [0, 1900, 1080, 2400]) };
        let title = Node { text: Some("Now playing".into()), ..node(2, 0, [40, 1940, 1040, 2000]) };
        tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), button.clone(), sheet, title])])
    };
    let collapsed = {
        let sheet = drawn(2, bits::COLLAPSED, [0, 1900, 1080, 2400]);
        let title = Node { text: Some("Now playing".into()), ..node(2, 0, [40, 1940, 1040, 2000]) };
        tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), button.clone(), sheet, title])])
    };
    let hittable = |tree: &Tree| read(tree, false).nodes.iter().map(|node| node.hittable).collect::<Vec<_>>();
    assert_eq!(hittable(&over(vec!["Expand the bottom sheet".into()])), [true, false, true, true]);
    assert_eq!(hittable(&collapsed), [true, false, true, true]);
    assert_eq!(hittable(&over(Vec::new())), [true; 4]);
}

#[test]
fn clear_part_rejects_undersized_or_empty_initial_bounds() {
    for bounds in [
        Bounds { left: 0, top: 0, right: 0, bottom: 100 },
        Bounds { left: 0, top: 0, right: CLEAR_PART - 1, bottom: 100 },
        Bounds { left: 0, top: 0, right: 100, bottom: CLEAR_PART - 1 },
        Bounds { left: 100, top: 0, right: 50, bottom: 100 },
    ] {
        assert_eq!(clear_part(bounds, &[]), None, "{bounds:?}");
    }
    let exact = Bounds { left: 10, top: 20, right: 10 + CLEAR_PART, bottom: 20 + CLEAR_PART };
    assert_eq!(clear_part(exact, &[]), Some(exact));
}

#[test]
fn a_tap_stays_above_the_strip_where_a_touch_starts_a_gesture_of_android() {
    let row = |view: u32, bits: u32, top: i32| Node { view, ..node(1, bits, [0, top, 1080, 2400]) };
    let rows =
        vec![node(0, 0, [0, 0, 1080, 2400]), row(1, bits::CLICKABLE, 2200), row(2, 0, 2290), row(3, 0, 2300), row(4, bits::EDITABLE | bits::FOCUSED, 2330)];
    let mut screen = tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, rows)]);
    let geometry = |tree: &Tree| Geometry::new(tree.display, AndroidCoordinates::Dp);
    let taps = |tree: &Tree| {
        let (nodes, beside) = shown_beside(tree, &geometry(tree));
        nodes.iter().zip(beside).map(|(node, beside)| (node.hittable, beside)).collect::<Vec<_>>()
    };
    assert_eq!(taps(&screen), [(true, None); 5], "with navigation buttons and in apksim nothing changes");
    assert_eq!(read(&screen, false).gesture_top, None);

    screen.display.gesture_strip = 84;
    let above = (true, Some((540, 2303)));
    assert_eq!(taps(&screen), [(true, None), (true, None), above, (false, None), (false, None)], "one with too little above the strip takes none");
    assert_eq!([2315, 2316].map(|y| is_covered_at(&screen, 1, (540, y))), [false, true]);
    assert_eq!(clear_of_app(&screen, 4), Some((540, 2365)), "a field with the focus takes its text without a touch");
    let shown = read(&screen, false);
    assert_eq!((shown.gesture_top, shown.viewport.height), (Some(2316.0 / 2.625), 2400.0 / 2.625));
    let kept_by_the_strip = |tree: &Tree| read(tree, false).nodes[..5].iter().map(|node| node.under_gestures).collect::<Vec<_>>();
    assert_eq!(kept_by_the_strip(&screen), [false, false, false, true, true]);

    let scrim = Node { drawing_order: 9, ..node(1, bits::CLICKABLE, [0, 0, 1080, 2400]) };
    let dialog = window(APPLICATION, 2, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400])]);
    let mut under_view = screen.clone();
    under_view.windows[0].nodes.push(scrim);
    let mut under_window = screen;
    under_window.windows.push(dialog);
    for covered in [under_view, under_window] {
        assert_eq!(kept_by_the_strip(&covered), [false; 5], "a cover keeps the tap away as well");
    }
}

#[test]
fn a_tap_reaches_what_nothing_covers() {
    let button = |order: u16, bounds: [i32; 4]| Node { drawing_order: order, ..node(1, bits::CLICKABLE, bounds) };
    let app = window(
        APPLICATION,
        1,
        "dev.app",
        WHOLE,
        vec![
            node(0, 0, [0, 0, 1080, 2400]),
            // Under the footer, which is listed first but drawn last.
            button(2, [0, 2200, 1080, 2400]),
            button(1, [0, 2250, 1080, 2350]),
            // A label in its own button is not covered by it.
            button(1, [0, 1000, 1080, 1100]),
            node(2, 0, [100, 1020, 400, 1080]),
            // Under the keyboard's keys, and beside them where the keyboard's window lets touches through.
            button(1, [0, 1700, 1080, 1800]),
            button(1, [0, 1400, 1080, 1500]),
            // Scrolled off the screen.
            button(1, [0, 2390, 1080, 2500]),
        ],
    );
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, Vec::new());
    keyboard.touchable = Bounds { left: 0, top: 1600, right: 1080, bottom: 2100 };
    let read = read(&tree(vec![app, keyboard]), false);
    assert_eq!(read.nodes.iter().map(|node| node.hittable).collect::<Vec<_>>(), [true, true, false, true, true, false, true, false]);
    let through = read.nodes.iter().filter(|node| node.touchable == Some(false)).map(|node| node.index);
    assert_eq!(through.collect::<Vec<_>>(), [0, 4], "what takes no click lets a touch through");
    let KeyboardInfo::Visible { frame } = read.keyboard else { panic!("{:?}", read.keyboard) };
    assert_eq!((frame.y, frame.height), (1600.0 / 2.625, 500.0 / 2.625));
}

#[test]
fn a_toast_is_read_over_the_app_and_takes_nothing_from_it() {
    let button = node(1, bits::CLICKABLE, [0, 2100, 1080, 2300]);
    let mut app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), button]);
    app.active = true;
    let frame = [329, 2159, 751, 2274];
    let message = Node { text: Some("Saved to drafts".into()), ..node(1, 0, frame) };
    // As the server writes it: a system window in front, of the app that posted it, which takes no touches.
    let mut toast = window(3, 2, "dev.app", Bounds { left: 329, top: 2159, right: 751, bottom: 2274 }, vec![node(0, 0, frame), message]);
    toast.touchable = Bounds::default();
    let read = read(&tree(vec![toast, app]), false);
    assert_eq!(read.nodes.iter().map(|node| node.label.as_deref()).collect::<Vec<_>>(), [None, None, None, Some("Saved to drafts")]);
    let reached: Vec<_> = read.nodes.iter().map(|node| node.hittable).collect();
    assert_eq!(reached, [true, true, false, false], "a tap on the toast goes through it to the button, which takes it");
    let windows: Vec<_> = read.nodes.iter().map(|node| node.window_id.as_deref()).collect();
    assert_eq!(windows, [Some("1"), Some("1"), None, None], "a toast is over the screen, and no window that takes its place");
    assert_eq!((read.app_bundle_id.as_deref(), read.truncated), (Some("dev.app"), false));
}

#[test]
fn a_keyboard_that_slid_out_is_absent_although_its_window_stays() {
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, vec![node(0, 0, [0, 2400, 1080, 3200])]);
    keyboard.touchable = Bounds { left: 0, top: 2400, right: 1080, bottom: 3200 };
    assert_eq!(read(&tree(vec![keyboard]), false).keyboard, KeyboardInfo::Absent);
    assert_eq!(read(&tree(Vec::new()), false).keyboard, KeyboardInfo::Unknown);
}

#[test]
fn a_field_shows_its_value_unless_it_is_a_hint_or_a_secret() {
    let field = |bits: u32, text: &str| Node { text: Some(text.into()), hint: Some("Email".into()), ..node(0, bits | bits::EDITABLE, [0, 0, 100, 100]) };
    let values = [field(0, "a@b.c"), field(bits::HINT_SHOWING, "Email"), field(bits::PASSWORD, "hunter2")].map(|field| {
        let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![field])]), false);
        (read.nodes[0].value.clone(), read.nodes[0].secure)
    });
    assert_eq!(values, [(Some("a@b.c".into()), false), (None, false), (None, true)]);

    // The text of a field is its value and no name, so a description that reads the same is not dropped as a repeat of it.
    let described = Node { description: Some("Name field".into()), ..field(0, "Name field") };
    let named = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![described])]), false).nodes.remove(0);
    assert_eq!((named.content_description.as_deref(), named.placeholder.as_deref()), (Some("Name field"), Some("Email")));

    // A content-desc that is the node's only text is preserved; one that repeats visible text or an empty field's hint is dropped.
    let icon = Node { description: Some("Close".into()), ..node(0, bits::CLICKABLE, [0, 0, 100, 100]) };
    let echoed = Node { text: Some("Save".into()), description: Some("Save".into()), ..node(0, bits::CLICKABLE, [0, 0, 100, 100]) };
    let empty_described = Node { text: None, description: Some("Email".into()), hint: Some("Email".into()), ..node(0, bits::EDITABLE, [0, 0, 100, 100]) };
    let empty_distinct = Node { text: None, description: Some("Work email".into()), hint: Some("Email".into()), ..node(0, bits::EDITABLE, [0, 0, 100, 100]) };
    let descs: Vec<Option<String>> = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![icon, echoed, empty_described, empty_distinct])]), false)
        .nodes
        .into_iter()
        .map(|node| node.content_description)
        .collect();
    assert_eq!(descs, [Some("Close".into()), None, None, Some("Work email".into())]);

    // Android calls a field that is disabled or read-only not editable.
    let locked = |class: &str| Node { class: Some(class.into()), text: Some("Locked".into()), ..node(0, 0, [0, 0, 100, 100]) };
    let locked = ["android.widget.EditText", "android.widget.AutoCompleteTextView", "android.widget.TextView"].map(locked);
    let nodes = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, locked.into())]), false).nodes;
    assert_eq!(nodes.iter().map(|node| node.value.as_deref()).collect::<Vec<_>>(), [Some("Locked"), Some("Locked"), None]);
}

#[test]
fn a_control_with_a_range_reads_the_words_of_its_app_or_else_the_number() {
    let slider = |range: [f32; 3], state: Option<&str>, description: Option<&str>| Node {
        class: Some("android.widget.SeekBar".into()),
        range: Some(Range { min: range[0], max: range[1], current: range[2] }),
        state: state.map(str::to_owned),
        description: description.map(str::to_owned),
        ..node(0, 0, [0, 0, 100, 100])
    };
    let cases = [
        ("a SeekBar, whose state is its share of the range", slider([0.0, 100.0, 30.0], Some("30%"), Some("Volume")), Some("Volume"), "30"),
        ("a SeekBar in Arabic-Indic digits", slider([0.0, 100.0, 30.0], Some("\u{663}\u{660}\u{66a}"), Some("Volume")), Some("Volume"), "30"),
        ("a SeekBar in Persian digits", slider([0.0, 100.0, 30.0], Some("\u{6f3}\u{6f0}%"), Some("Volume")), Some("Volume"), "30"),
        ("a SeekBar of another range", slider([0.0, 200.0, 60.0], Some("30%"), None), None, "60"),
        ("a Material 3 Slider that snapped to a step", slider([0.0, 100.0, 30.000002], Some("30.0"), None), None, "30"),
        ("a Compose progress bar", slider([0.0, 1.0, 0.3], Some("30 percent."), None), None, "0.3"),
        ("a slider below zero", slider([-10.0, 10.0, -5.0], Some("-5.0"), None), None, "-5"),
        ("a Compose slider just off its start, which says 1 and not 0", slider([0.0, 1.0, 0.004], Some("1 percent."), None), None, "0.004"),
        ("a state its app wrote", slider([1.0, 5.0, 3.0], Some("3 stars"), Some("Rating")), Some("Rating"), "3 stars"),
        ("the same at the start of its range", slider([1.0, 5.0, 1.0], Some("1 star"), Some("Rating")), Some("Rating"), "1 star"),
        ("a Compose slider at its start, in German", slider([0.0, 10.0, 0.0], Some("0\u{a0}Prozent."), None), None, "0"),
        ("a unit at the start, where the number is the share too", slider([0.0, 60.0, 0.0], Some("0 seconds"), None), None, "0 seconds"),
        ("the same a step on, where the share rounds to 2", slider([0.0, 60.0, 1.0], Some("1 seconds"), None), None, "1 seconds"),
        ("a unit on a range of 0 to 100", slider([0.0, 100.0, 30.0], Some("30 dB"), None), None, "30 dB"),
        ("a state with a sign for its unit", slider([0.0, 500.0, 120.0], Some("$120"), None), None, "$120"),
        ("the same where the number is also the share", slider([0.0, 100.0, 50.0], Some("$50"), None), None, "$50"),
        ("a range far smaller than one", slider([0.0, 0.00001, 0.000004], None, None), None, "0.000004"),
        ("a part of one on a range far larger", slider([0.0, 100_000.0, 0.25], None, None), None, "0.25"),
        ("a state in words alone", slider([0.0, 2.0, 1.0], Some("Medium"), None), None, "Medium"),
        ("a React Native control with a value text", slider([1.0, 5.0, 4.0], None, Some("Rating, 4 of 5")), Some("Rating"), "4 of 5"),
        ("a React Native control with none", slider([1.0, 5.0, 4.0], None, Some("Rating")), Some("Rating"), "4"),
        ("a label with a comma of its own", slider([0.0, 10.0, 4.0], None, Some("Brightness, display")), Some("Brightness, display"), "4"),
        ("no description at all", slider([0.0, 1.0, 0.33333334], None, None), None, "0.333333"),
    ];
    for (what, slider, name, value) in cases {
        let nodes = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![slider])]), false).nodes;
        assert_eq!((nodes[0].label.as_deref(), nodes[0].value.as_deref()), (name, Some(value)), "{what}");
    }
    // Without a range, the state is the value as it is.
    let state = Node { state: Some("In progress".into()), ..node(0, 0, [0, 0, 100, 100]) };
    let nodes = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![state])]), false).nodes;
    assert_eq!(nodes[0].value.as_deref(), Some("In progress"));

    // A Spinner exposes its visible selected child text as its value in both full and interactive trees.
    let spinner = vec![
        Node { class: Some("android.widget.Spinner".into()), description: Some("Country".into()), ..node(0, bits::CLICKABLE, [0, 0, 200, 60]) },
        Node { class: Some("android.widget.TextView".into()), text: Some("Poland".into()), ..node(1, 0, [0, 0, 200, 60]) },
        Node { class: Some("android.widget.TextView".into()), text: Some("Hidden".into()), bits: bits::ENABLED, ..node(1, 0, [0, 0, 200, 60]) },
    ];
    let interpreted = interpret(tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, spinner)]));
    assert_eq!(read(&interpreted, false).nodes[0].value.as_deref(), Some("Poland"));
    assert_eq!(read(&interpreted, true).nodes[0].value.as_deref(), Some("Poland"));
}

#[test]
fn a_control_says_whether_what_it_opens_is_open() {
    let headers = [bits::COLLAPSED, bits::EXPANDED, 0].map(|state| node(0, state | bits::CLICKABLE, [0, 0, 100, 100]));
    let nodes = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, headers.into())]), false).nodes;
    assert_eq!(nodes.iter().map(|node| node.expanded).collect::<Vec<_>>(), [Some(false), Some(true), None]);
}

/// The rows of a system menu. Android disables the row of an action that is off, and leaves the title in it enabled.
#[test]
fn what_a_disabled_control_holds_is_disabled_with_it() {
    let off = |node: Node| Node { bits: node.bits & !bits::ENABLED, ..node };
    let nodes = vec![
        node(0, 0, [0, 0, 500, 600]),
        off(node(1, bits::CLICKABLE, [0, 0, 500, 100])),
        node(2, 0, [0, 0, 400, 100]),
        node(3, 0, [0, 0, 400, 100]),
        node(2, bits::CLICKABLE, [400, 0, 500, 100]),
        node(3, 0, [400, 0, 500, 100]),
        node(2, bits::CHECKABLE, [300, 0, 400, 100]),
        node(1, bits::CLICKABLE, [0, 100, 500, 200]),
        node(2, 0, [0, 100, 500, 200]),
        // A layout that turned off a gesture of its own, as a `SwipeRefreshLayout` does to stop a pull to refresh.
        off(node(1, 0, [0, 200, 500, 600])),
        node(2, 0, [0, 200, 500, 300]),
        // A disabled React Native touchable (ViewGroup, focusable, non-clickable) and its text label.
        off(Node { class: Some("android.view.ViewGroup".into()), ..node(1, bits::FOCUSABLE, [0, 300, 500, 400]) }),
        node(2, 0, [0, 300, 500, 400]),
    ];
    let read = read(&disable_contents(tree(vec![window(APPLICATION, 1, "android", WHOLE, nodes)])), false);
    let enabled: Vec<bool> = read.nodes.iter().map(|node| node.enabled).collect();
    assert_eq!(enabled[..9], [true, false, false, false, true, true, true, true, true], "a button and a checkbox in the row speak for themselves");
    assert_eq!(enabled[9..11], [false, true], "what a disabled layout holds is as live as before");
    assert_eq!(enabled[11..], [false, false], "a disabled focusable ViewGroup hands disabled down to its label");
    assert!(!read.nodes[3].hittable && read.nodes[5].hittable && read.nodes[10].hittable && !read.nodes[12].hittable);
}

/// The tabs of react-native-tab-view, which draws each label twice and fades one of them out, and the page beside the open one.
#[test]
fn what_the_user_sees_nothing_of_is_left_out() {
    let named = |name: &str, node: Node| Node { text: Some(name.into()), ..node };
    let unseen = |node: Node| Node { bits: node.bits & !bits::VISIBLE, ..node };
    let nodes = vec![
        unseen(node(0, 0, [0, 0, 1080, 2400])),
        named("tab", node(1, bits::CLICKABLE, [0, 0, 540, 100])),
        named("Article", node(2, 0, [0, 0, 540, 100])),
        unseen(node(2, 0, [0, 0, 540, 100])),
        named("Article", unseen(node(3, 0, [0, 0, 540, 100]))),
        named("pager", unseen(node(1, 0, [0, 100, 1080, 2400]))),
        named("page", unseen(node(2, bits::CLICKABLE, [1080, 100, 1080, 2400]))),
        named("open page", node(2, bits::CLICKABLE, [0, 100, 1080, 2400])),
        named("later page", unseen(node(2, 0, [1080, 100, 1080, 2400]))),
    ];
    let hidden = window(APPLICATION, 2, "dev.app", WHOLE, vec![unseen(node(0, 0, [0, 0, 1080, 2400])), unseen(node(1, 0, [0, 0, 1080, 2400]))]);
    let shown = tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes), hidden]);
    let read = |interactive_only| {
        let nodes = read(&shown, interactive_only).nodes;
        nodes.into_iter().map(|node| (node.index, node.depth, node.label.unwrap_or_default())).collect::<Vec<_>>()
    };
    let row = |index, depth, label: &str| (index, depth, label.to_owned());
    assert_eq!(read(false), [row(0, 0, ""), row(1, 1, "tab"), row(2, 2, "Article"), row(3, 1, "pager"), row(4, 2, "open page"), row(5, 0, "")]);
    assert_eq!(read(true), [row(0, 0, "tab"), row(1, 0, "open page")]);
}

/// Android calls what is all under the keyboard invisible as well.
#[test]
fn what_is_under_the_keyboard_stays_as_hidden() {
    let unseen = |top: i32, bottom: i32| Node { bits: bits::ENABLED, ..node(1, 0, [0, top, 1080, bottom]) };
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), unseen(200, 300), unseen(1700, 1800), unseen(1700, 1600)]);
    let mut keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, Vec::new());
    keyboard.touchable = Bounds { left: 0, top: 1600, right: 1080, bottom: 2400 };
    let nodes = read(&tree(vec![app, keyboard]), false).nodes;
    assert_eq!(nodes.iter().map(|node| (node.rect.y, node.invisible)).collect::<Vec<_>>(), [(0.0, false), (1700.0 / 2.625, true)]);
}

/// The header of a profile in Bluesky, which has a second Follow button that fades in on a scroll.
#[test]
fn an_icon_in_a_faded_button_does_not_bring_the_button_back() {
    let follow = |bits: u32, top: i32| Node { bits, resource_id: Some("followBtn".into()), ..node(1, 0, [700, top, 950, top + 90]) };
    let icon = |depth: u32, class: &str, top: i32| Node { class: Some(format!("com.horcrux.svg.{class}")), ..node(depth, 0, [720, top, 760, top + 40]) };
    let group = |top: i32| Node { bits: bits::ENABLED, ..icon(3, "GroupView", top) };
    let empty = |node: Node| Node { bounds: Bounds { right: node.bounds.left, ..node.bounds }, ..node };
    let button = |bits: u32, top: i32| [follow(bits, top), icon(2, "SvgView", top), empty(group(top)), icon(4, "PathView", top)];
    let nodes = [vec![node(0, 0, [0, 0, 1080, 2400])], button(bits::ENABLED, 150).to_vec(), button(SHOWN, 420).to_vec()].concat();
    let read = read(&hide_faded_drawings(tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)])), false);
    assert_eq!(read.nodes.iter().map(|node| (node.depth, node.rect.y)).collect::<Vec<_>>(), [(0, 0.0), (1, 160.0), (2, 160.0), (3, 160.0), (4, 160.0)]);
}

#[test]
fn interactive_nodes_hang_under_the_nearest_one_kept() {
    let nodes = vec![
        node(0, 0, [0, 0, 1080, 2400]),
        node(1, bits::SCROLLABLE, [0, 0, 1080, 2400]),
        node(2, 0, [0, 0, 1080, 100]),
        node(3, bits::CLICKABLE, [0, 0, 1080, 100]),
        node(4, 0, [0, 0, 500, 100]),
        node(1, bits::EDITABLE, [0, 200, 1080, 300]),
    ];
    let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)]), true);
    assert_eq!(read.nodes.iter().map(|node| (node.index, node.depth)).collect::<Vec<_>>(), [(0, 0), (1, 1), (2, 0)]);
}

#[test]
fn a_control_named_by_its_content_keeps_it_among_the_interactive_nodes() {
    const ROW: [i32; 4] = [0, 0, 1080, 100];
    let view = |depth, bits| Node { class: Some("android.view.View".into()), ..node(depth, bits, ROW) };
    let text = |depth, text: &str| Node { text: Some(text.into()), ..node(depth, 0, ROW) };
    let button = |description: Option<&str>| Node {
        class: Some("android.widget.Button".into()),
        description: description.map(Into::into),
        ..node(1, bits::CLICKABLE, ROW)
    };
    let tab = Node { role_description: Some("Tab".into()), ..view(1, bits::SELECTED) };
    let menu = Node { role_description: Some("Menu".into()), ..view(1, bits::FOCUSABLE) };
    let hidden = Node { bits: bits::ENABLED, ..view(2, 0) };
    let controls = vec![button(None), view(2, 0), text(3, "Save"), tab, text(2, "Home"), hidden, text(3, "Draft")];
    let others = vec![button(Some("Close")), text(2, "x"), view(1, bits::CLICKABLE), text(2, "Card"), menu, text(2, "Open")];
    let nodes = [vec![view(0, bits::SCROLLABLE)], controls, others].concat();
    let labels = |interactive_only| {
        let read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes.clone())]), interactive_only);
        read.nodes.into_iter().map(|node| (node.depth, node.role, node.label)).collect::<Vec<_>>()
    };
    let (full, interactive) = (labels(false), labels(true));
    assert_eq!(interactive[..6], full[..6]);
    assert_eq!(
        interactive[6..],
        [8, 10, 12].map(|at| full[at].clone()),
        "no hidden part of a control, a control with a name, and a view with no role that its content names"
    );

    let visited = Node { role_description: Some("link visited".into()), ..view(1, bits::CLICKABLE) };
    let visited_read = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, vec![view(0, bits::SCROLLABLE), visited, text(2, "Unix-like")])]), true);
    let visited_labels: Vec<_> = visited_read.nodes.iter().filter_map(|node| node.label.as_deref()).collect();
    assert_eq!(visited_labels, ["Unix-like"]);
}

#[test]
fn a_tree_with_children_left_out_or_no_answer_is_truncated() {
    let partial = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, bits::PARTIAL, [0, 0, 1080, 2400])]);
    assert!(read(&tree(vec![partial]), false).truncated);
    let silent = read(&tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, Vec::new())]), false);
    assert!(silent.truncated);
    let app = window(APPLICATION, 1, "dev.app", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400])]);
    let keyboard = window(INPUT_METHOD, 2, "ime", WHOLE, vec![node(0, bits::PARTIAL, [0, 1600, 1080, 2400])]);
    assert!(!read(&tree(vec![app, keyboard]), false).truncated, "keys that come and go are no part of the app");
}

#[test]
fn a_bar_that_answers_does_not_stand_in_for_the_app_that_does_not() {
    let bar = window(3, 5, "com.android.systemui", WHOLE, vec![node(0, 0, [0, 0, 1080, 63])]);
    let app = |active, nodes| Window { active, ..window(APPLICATION, 1, "dev.app", WHOLE, nodes) };
    let shown = || vec![node(0, 0, [0, 0, 1080, 2400])];
    let told = |windows: Vec<Window>| {
        let tree = tree(windows);
        (read(&tree, false).truncated, unanswered(&tree).is_some())
    };
    assert_eq!(told(vec![app(true, vec![]), bar.clone()]), (true, true));
    assert_eq!(told(vec![bar.clone()]), (true, false), "no app is up that could have answered");
    assert_eq!(told(vec![app(true, shown()), bar.clone()]), (false, false));
    let dialog = Window { active: true, ..window(APPLICATION, 2, "dev.app", WHOLE, shown()) };
    assert_eq!(told(vec![app(false, vec![]), dialog, bar.clone()]), (true, false), "the app behind a dialog can be seen too");
    let other = Window { active: false, ..window(APPLICATION, 2, "dev.other", WHOLE, shown()) };
    assert_eq!(told(vec![app(true, vec![]), other, bar.clone()]), (true, true), "a split-screen neighbor does not stand in for the active app");
    let lock_screen = Window { active: true, ..bar };
    assert_eq!(told(vec![lock_screen]), (false, false));
}

fn answered(ids: &[&str], action: AlertAction) -> Option<String> {
    let nodes: Vec<RawNode> = (0..)
        .zip(ids)
        .map(|(index, id)| RawNode {
            identifier: Some((*id).into()),
            enabled: true,
            rect: Rect { x: 0.0, y: 0.0, width: 10.0, height: 10.0 },
            ..RawNode::new(index, 0, "android.widget.Button")
        })
        .collect();
    alert_button(&nodes, action).and_then(|node| node.identifier.clone())
}

#[test]
fn an_alert_is_answered_with_the_button_that_means_it() {
    use AlertAction::{Accept, Dismiss};
    const ASKS: &str = "com.android.permissioncontroller:id/";
    let ids = |names: &[&str]| names.iter().map(|name| format!("{ASKS}{name}")).collect::<Vec<_>>();
    let prompt = ids(&["permission_message", "permission_allow_foreground_only_button", "permission_allow_one_time_button", "permission_deny_button"]);
    let prompt: Vec<&str> = prompt.iter().map(String::as_str).collect();
    assert_eq!(answered(&prompt, Accept), Some(format!("{ASKS}permission_allow_foreground_only_button")));
    assert_eq!(answered(&prompt, Dismiss), Some(format!("{ASKS}permission_deny_button")));

    // What Android asks of an app that has some photos already, or the location only while it is open.
    for refuses in ["permission_dont_allow_more_selected_button", "permission_no_upgrade_button", "permission_no_upgrade_and_dont_ask_again_button"] {
        let only = ids(&["permission_message", refuses]);
        assert_eq!(answered(&only.iter().map(String::as_str).collect::<Vec<_>>(), Dismiss), Some(format!("{ASKS}{refuses}")));
    }

    let dialog = ["android:id/button2", "android:id/button1"];
    assert_eq!((answered(&dialog, Accept), answered(&dialog, Dismiss)), (Some("android:id/button1".into()), Some("android:id/button2".into())));
    assert_eq!(answered(&["android:id/button1"], Dismiss).as_deref(), Some("android:id/button1"), "a dialog with one button");
    assert_eq!(answered(&["android:id/aerr_restart", "android:id/aerr_close"], Dismiss).as_deref(), Some("android:id/aerr_close"));
    // An app may name a button of its own like one of the system's.
    assert_eq!(answered(&["dev.app:id/permission_allow_button"], Accept), None);
}

#[test]
fn a_compose_control_takes_the_class_of_its_role() {
    let view = |depth, bits, bounds| Node { class: Some("android.view.View".into()), ..node(depth, bits, bounds) };
    let role = |depth, bounds| Node { class: Some("android.widget.CheckBox".into()), ..node(depth, 0, bounds) };
    let text = |depth| Node { text: Some("Accept terms".into()), ..node(depth, 0, [100, 0, 500, 100]) };
    let folded = |nodes: Vec<Node>| read(&fold_roles(tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)])), false).nodes;
    const ROW: [i32; 4] = [0, 0, 1080, 100];
    const BOX: [i32; 4] = [0, 0, 100, 100];
    let row = view(1, bits::CLICKABLE | bits::CHECKABLE | bits::CHECKED, ROW);

    let nodes = folded(vec![view(0, 0, [0, 0, 1080, 2400]), row.clone(), role(2, BOX), text(2), row.clone(), text(2), role(2, BOX)]);
    let read: Vec<_> = nodes.iter().map(|node| (node.index, node.depth, node.role.as_str(), node.checked, node.label.as_deref())).collect();
    let (control, label) = ("android.widget.CheckBox", "android.widget.TextView");
    let checked = Some(Checked::State(true));
    assert_eq!(
        read,
        [
            (0, 0, "android.view.View", None, None),
            (1, 1, control, checked, None),
            (2, 2, label, None, Some("Accept terms")),
            (3, 1, control, checked, None),
            (4, 2, label, None, Some("Accept terms")),
        ]
    );

    // A segment whose neighbour covers its edge, and a switch and a tab, whose role is in words.
    let words = |words: &str| Node { class: Some("android.view.View".into()), role_description: Some(words.into()), ..role(2, ROW) };
    let nodes = folded(vec![
        view(0, 0, [0, 0, 1080, 2400]),
        view(1, bits::CHECKABLE, [97, 0, 180, 100]),
        Node { class: Some("android.widget.RadioButton".into()), ..role(2, [96, 10, 181, 90]) },
        row.clone(),
        words("Switch"),
        view(1, bits::CLICKABLE, ROW),
        words("Tab"),
        view(1, bits::SELECTED, ROW),
        words("Tab"),
    ]);
    let read: Vec<_> = nodes[1..].iter().map(|node| (node.role.as_str(), node.role_description.as_deref())).collect();
    let tab = ("android.view.View", Some("Tab"));
    assert_eq!(read, [("android.widget.RadioButton", None), ("android.view.View", Some("Switch")), tab, tab]);

    // A control of its own, in a container that is one too or only looks like it.
    for (why, container, children) in [
        ("the container takes no input", view(1, 0, ROW), vec![role(2, BOX)]),
        ("the container is a native one", Node { class: Some("android.widget.LinearLayout".into()), ..row.clone() }, vec![role(2, BOX)]),
        ("another class", row.clone(), vec![Node { class: Some("android.widget.ImageView".into()), ..role(2, BOX) }]),
        ("it takes input", row.clone(), vec![Node { bits: SHOWN | bits::CHECKABLE, ..role(2, BOX) }]),
        ("it takes text", row.clone(), vec![Node { bits: SHOWN | bits::EDITABLE, ..role(2, BOX) }]),
        ("it is hidden", row.clone(), vec![Node { bits: bits::ENABLED, ..role(2, BOX) }]),
        ("it has a text", row.clone(), vec![Node { text: Some("On".into()), ..role(2, BOX) }]),
        ("it has a description", row.clone(), vec![Node { description: Some("On".into()), ..role(2, BOX) }]),
        ("it has a state", row.clone(), vec![Node { state: Some("40 percent".into()), ..role(2, BOX) }]),
        ("it is selected", row.clone(), vec![Node { bits: SHOWN | bits::SELECTED, ..role(2, BOX) }]),
        ("it has an id", row.clone(), vec![Node { resource_id: Some("box".into()), ..role(2, BOX) }]),
        ("it has a child", row.clone(), vec![role(2, BOX), text(3)]),
        ("it is beside the container", row.clone(), vec![role(2, [0, 100, 100, 200])]),
        ("there are two", row.clone(), vec![role(2, BOX), role(2, BOX)]),
        ("it is no direct child", row.clone(), vec![view(2, 0, ROW), role(3, BOX)]),
    ] {
        let nodes = [vec![view(0, 0, [0, 0, 1080, 2400]), container], children].concat();
        let classes: Vec<_> = nodes.iter().filter(|node| node.has(bits::VISIBLE)).map(|node| node.class.clone().unwrap()).collect();
        assert_eq!(folded(nodes).iter().map(|node| node.role.clone()).collect::<Vec<_>>(), classes, "{why}");
    }
}

#[test]
fn banded_front_matches_linear_scan_with_overlaps_sheets_and_gestures() {
    let mut nodes = vec![node(0, 0, [0, 0, 1080, 2400])];
    // Tall view spanning multiple bands whose center is covered by two partial blockers in different bands.
    let mut tall = node(1, bits::CLICKABLE, [100, 100, 980, 700]);
    tall.drawing_order = 1;
    let tall_at = nodes.len();
    nodes.push(tall);
    // Blocker A (drawn earlier in DFS than B) covers tall's center (540, 400) and upper-middle bands.
    let mut cover_a = node(1, bits::CLICKABLE, [300, 200, 800, 500]);
    cover_a.drawing_order = 50;
    nodes.push(cover_a);
    // Blocker B (drawn later in DFS) covers the right side of the remaining bottom sliver so DFS cut order matters.
    let mut cover_b = node(1, bits::CLICKABLE, [100, 350, 560, 700]);
    cover_b.drawing_order = 51;
    nodes.push(cover_b);
    // Row blocked solely by the bottom gesture strip (top >= 2316).
    let mut gesture_row = node(1, bits::CLICKABLE, [100, 2320, 980, 2390]);
    gesture_row.drawing_order = 52;
    let gesture_at = nodes.len();
    nodes.push(gesture_row);
    // Off-screen/empty bounds node.
    let mut offscreen = node(1, bits::CLICKABLE, [100, -100, 300, -20]);
    offscreen.drawing_order = 53;
    nodes.push(offscreen);
    // Pad past Y_BAND_MIN_TOUCHED so the strip index is active.
    for row in 0..20i32 {
        let top = 800 + row * 70;
        let mut item = node(1, bits::CLICKABLE | bits::FOCUSABLE, [20, top, 1060, top + 60]);
        item.drawing_order = (row + 2) as u16;
        nodes.push(item);
    }
    let mut sheet = node(1, bits::CLICKABLE, [0, 1600, 1080, 2300]);
    sheet.drawing_order = 100;
    nodes.push(sheet);
    let mut tree = tree(vec![window(APPLICATION, 1, "dev.app", WHOLE, nodes)]);
    tree.display.gesture_strip = 84;
    let indexed = Front::of_touches(&tree, &tree.windows[0], true);
    assert!(indexed.bands.is_some());
    let linear = Front::of_touches(&tree, &tree.windows[0], false);
    // Tall view gets a specific clear_part point beside both multi-band blockers (not its covered center).
    let tall_tap = indexed.tap(tall_at, &WHOLE).expect("tall view has a clear sliver beside both blockers");
    assert_ne!(tall_tap, center(&tree.windows[0].nodes[tall_at].bounds));
    assert_eq!(tall_tap, linear.tap(tall_at, &WHOLE).unwrap());
    // Gesture-strip row is blocked only when gestures are on.
    assert_eq!(indexed.tap(gesture_at, &WHOLE), None);
    assert_eq!(indexed.tap_without_gestures(gesture_at, &WHOLE), Some((540, 2355)));
    for at in 0..tree.windows[0].nodes.len() {
        assert_eq!(indexed.tap(at, &WHOLE), linear.tap(at, &WHOLE), "tap at {at}");
        assert_eq!(indexed.tap_without_gestures(at, &WHOLE), linear.tap_without_gestures(at, &WHOLE), "no-gesture tap at {at}");
    }
}

#[test]
fn tap_aim_clips_to_scrollable_ancestors_when_overlapping_and_preserves_fixed_descendants() {
    let scroller = node(1, bits::SCROLLABLE, [40, 400, 900, 800]);
    // Child extends 100 px below scroller bottom (800): unclipped center is y=825 (outside scroller), clipped center is y=775.
    let clipped = node(2, bits::CLICKABLE, [40, 750, 700, 900]);
    // Fixed-position descendant completely outside scroller keeps its own center.
    let fixed = node(2, bits::CLICKABLE, [40, 1200, 700, 1300]);
    let t = tree(vec![window(APPLICATION, 1, "com.android.chrome", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), scroller, clipped, fixed])]);
    let (nodes, beside) = shown_beside(&t, &Geometry::new(t.display, AndroidCoordinates::Px));
    assert_eq!(beside[2], Some((370, 775)));
    assert_eq!(beside[3], None);
    assert!(nodes[3].hittable);
}

#[test]
fn a_row_that_its_list_can_still_scroll_to_is_not_tapped_outside_of_it() {
    let hittable = |more: u32, row: [i32; 4]| {
        let scroller = node(1, bits::SCROLLABLE | more, [40, 400, 900, 800]);
        let t = tree(vec![window(APPLICATION, 1, "com.android.chrome", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), scroller, node(2, bits::CLICKABLE, row)])]);
        shown_beside(&t, &Geometry::new(t.display, AndroidCoordinates::Px)).0[2].hittable
    };
    let (below, above) = ([40, 1200, 700, 1300], [40, 100, 700, 200]);
    assert!(!hittable(bits::MORE_BELOW, below));
    assert!(!hittable(bits::MORE_ABOVE, above));
    assert!(hittable(bits::MORE_ABOVE, below), "the list ends above it, so it is placed there on purpose");
    assert!(hittable(bits::MORE_BELOW, [40, 750, 700, 900]), "a part of it shows");
}

#[test]
fn chrome_indeterminate_checkbox_state_description_maps_to_mixed() {
    let mut cb = node(1, bits::CLICKABLE, [40, 200, 120, 280]);
    cb.class = Some("android.widget.CheckBox".into());
    cb.text = Some("Select all".into());
    cb.state = Some("Partially Checked".into());
    let t = tree(vec![window(APPLICATION, 1, "com.android.chrome", WHOLE, vec![node(0, 0, [0, 0, 1080, 2400]), cb])]);
    assert_eq!(read(&t, false).nodes[1].checked, Some(Checked::Mixed(Mixed::Mixed)));
}

#[test]
fn chrome_number_inputs_split_accessible_name_and_numeric_value() {
    let spin = |text: Option<&str>, state: Option<&str>| Node {
        class: Some("android.widget.EditText".into()),
        role_description: Some("spin button".into()),
        text: text.map(str::to_owned),
        state: state.map(str::to_owned),
        ..node(1, bits::EDITABLE | bits::CLICKABLE, [0, 100, 400, 180])
    };
    let parsed = interpret(tree(vec![window(
        APPLICATION,
        1,
        "com.android.chrome",
        WHOLE,
        vec![
            node(0, 0, [0, 0, 1080, 2400]),
            spin(Some("Quantity"), None),
            spin(Some("42, Quantity"), None),
            spin(Some("42, Amount, USD"), None),
            spin(Some("-3.14"), None),
            spin(Some("Quantity"), Some("99")),
        ],
    )]));
    let pairs: Vec<_> = parsed.windows[0].nodes[1..].iter().map(|n| (n.text.as_deref(), n.description.as_deref())).collect();
    assert_eq!(
        pairs,
        [(None, Some("Quantity")), (Some("42"), Some("Quantity")), (Some("42"), Some("Amount, USD")), (Some("-3.14"), None), (Some("99"), Some("Quantity")),]
    );
}
