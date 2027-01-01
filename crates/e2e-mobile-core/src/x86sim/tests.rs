use super::mcp::McpClient;
use super::session::X86simSession;
use super::tree::{X86Element, X86Snapshot, convert};
use super::{X86sim, id_of, is_x86sim, named};
use crate::call::{Call, CancelToken};
use crate::driver::MobileSession;
use crate::types::*;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

fn call(ms: u64) -> Call {
    Call::new("test", Duration::from_millis(ms), CancelToken::default())
}

struct TempScript {
    dir: PathBuf,
    path: PathBuf,
}

impl TempScript {
    fn new(name: &str, body: &str) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let dir = std::env::temp_dir().join(format!("e2e-x86sim-test-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).expect("temp dir");
        // Write to a sibling path and rename after chmod so parallel forks never hit ETXTBSY.
        let staging = dir.join(format!("{name}.tmp"));
        let path = dir.join(name);
        std::fs::write(&staging, body).expect("write script");
        let mut perms = std::fs::metadata(&staging).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&staging, perms).expect("chmod");
        std::fs::rename(&staging, &path).expect("rename script");
        Self { dir, path }
    }
}

impl Drop for TempScript {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn device_ids_round_trip_and_validate() {
    assert!(is_x86sim("x86sim:iphone-17"));
    assert!(!is_x86sim("9B1B2C3D-0000-4000-8000-00000000000F"));
    assert_eq!(id_of("spike-iphone"), "x86sim:spike-iphone");
    assert_eq!(named("x86sim:spike-iphone", &call(1000)).unwrap(), "spike-iphone");
    assert_eq!(named("x86sim:", &call(1000)).unwrap_err().code, DriverErrorCode::InvalidConfig);
    assert_eq!(named("x86sim:bad name", &call(1000)).unwrap_err().code, DriverErrorCode::InvalidConfig);
}

#[test]
fn snapshot_converts_roles_masks_bullet_passwords_ignores_offscreen_keys_and_keeps_disabled_interactive() {
    let snap = X86Snapshot {
        screen: [402.0, 874.0],
        front: vec!["com.example.app".into()],
        rot: Some(90),
        locked: Some(false),
        overlay: false,
        elements: vec![
            X86Element {
                role: "heading".into(),
                label: Some("Sign In".into()),
                value: None,
                id: None,
                frame: [16.0, 60.0, 200.0, 32.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: Some("UIWindow".into()),
                enabled: Some(true),
                selected: None,
                focused: None,
                covered: None,
                offscreen: None,
                ocr: None,
            },
            // Native UITextField password fields arrive as `textfield` with bullet characters.
            X86Element {
                role: "textfield".into(),
                label: Some("Password".into()),
                value: Some("\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}".into()),
                id: Some("password-input".into()),
                frame: [16.0, 120.0, 370.0, 44.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: Some("UIWindow".into()),
                enabled: Some(true),
                selected: None,
                focused: Some(true),
                covered: None,
                offscreen: None,
                ocr: None,
            },
            X86Element {
                role: "switch".into(),
                label: Some("Remember me".into()),
                value: Some("1".into()),
                id: Some("remember".into()),
                frame: [16.0, 180.0, 370.0, 44.0],
                hit: Some([360.0, 202.0]),
                app: "com.example.app".into(),
                layer: "app".into(),
                window: Some("UIWindow".into()),
                enabled: Some(true),
                selected: None,
                focused: None,
                covered: Some(false),
                offscreen: None,
                ocr: None,
            },
            X86Element {
                role: "button".into(),
                label: Some("Disabled Submit".into()),
                value: None,
                id: None,
                frame: [16.0, 240.0, 100.0, 44.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: Some("UIWindow".into()),
                enabled: Some(false),
                selected: None,
                focused: None,
                covered: None,
                offscreen: None,
                ocr: None,
            },
            // Offscreen keyboard keys must not falsely mark the software keyboard visible.
            X86Element {
                role: "key".into(),
                label: Some("q".into()),
                value: None,
                id: None,
                frame: [0.0, 900.0, 40.0, 42.0],
                hit: None,
                app: "com.apple.InputUI".into(),
                layer: "app".into(),
                window: Some("UIRemoteKeyboardWindow".into()),
                enabled: Some(true),
                selected: None,
                focused: None,
                covered: None,
                offscreen: Some(true),
                ocr: None,
            },
            X86Element {
                role: "text".into(),
                label: Some("OCR noise".into()),
                value: None,
                id: None,
                frame: [10.0, 10.0, 50.0, 20.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: None,
                enabled: None,
                selected: None,
                focused: None,
                covered: None,
                offscreen: None,
                ocr: Some(true),
            },
        ],
    };

    let full = convert(snap, 3.0, &SnapshotParams { interactive_only: false, for_screenshot: None }, 12.5);
    assert_eq!(full.raw.orientation, Orientation::LandscapeRight);
    assert_eq!(full.raw.unit, CoordinateUnit::Pt);
    assert_eq!(full.raw.scale, 3.0);
    assert_eq!(full.raw.nodes.len(), 5, "OCR element dropped");
    assert_eq!(full.raw.keyboard, KeyboardInfo::Absent, "offscreen keys do not count as a visible keyboard");

    assert_eq!(full.raw.nodes[0].role, "StaticText");
    assert!(full.raw.nodes[0].heading);

    assert_eq!(full.raw.nodes[1].role, "SecureTextField");
    assert!(full.raw.nodes[1].secure);
    assert_eq!(full.raw.nodes[1].value, None, "masked password value must be redacted");
    assert!(full.raw.nodes[1].focused);

    assert_eq!(full.raw.nodes[2].role, "Switch");
    assert_eq!(full.raw.nodes[2].checked, Some(Checked::State(true)));
    assert_eq!(full.hit_points[2], Some(Point { x: 360.0, y: 202.0 }));

    assert!(!full.raw.nodes[3].enabled);
    assert!(!full.raw.nodes[3].hittable);

    // interactive_only must still keep disabled controls so callers can assert disabled state.
    let snap2 = X86Snapshot {
        screen: [402.0, 874.0],
        front: vec!["com.example.app".into()],
        rot: Some(0),
        locked: Some(false),
        overlay: false,
        elements: vec![
            X86Element {
                role: "text".into(),
                label: Some("Plain".into()),
                value: None,
                id: None,
                frame: [0.0, 0.0, 50.0, 20.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: None,
                enabled: Some(true),
                selected: None,
                focused: None,
                covered: None,
                offscreen: None,
                ocr: None,
            },
            X86Element {
                role: "button".into(),
                label: Some("Disabled".into()),
                value: None,
                id: None,
                frame: [0.0, 40.0, 100.0, 40.0],
                hit: None,
                app: "com.example.app".into(),
                layer: "app".into(),
                window: None,
                enabled: Some(false),
                selected: None,
                focused: None,
                covered: None,
                offscreen: None,
                ocr: None,
            },
        ],
    };
    let interactive = convert(snap2, 3.0, &SnapshotParams { interactive_only: true, for_screenshot: None }, 5.0);
    assert_eq!(interactive.raw.nodes.len(), 1);
    assert_eq!(interactive.raw.nodes[0].label.as_deref(), Some("Disabled"));
    assert!(!interactive.raw.nodes[0].enabled);
}

#[test]
fn mcp_session_recovers_after_timeout_handles_alerts_locale_drag_and_inactive_foreground() {
    let script = TempScript::new(
        "fake-x86sim",
        r#"#!/usr/bin/env python3
import sys, json, struct, zlib, time, os

STATE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state.json")

def load_state():
    if os.path.exists(STATE_FILE):
        return json.load(open(STATE_FILE))
    return {"alert_open": True, "tapped": [], "locale": "languages: fr-CA\nlocale: fr_CA", "locale_calls": [], "drag_calls": []}

def save_state(s):
    json.dump(s, open(STATE_FILE, "w"))

def make_png(w, h):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x80\x80\x80\xff" * w for _ in range(h))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")

if len(sys.argv) > 1 and sys.argv[1] == "mcp":
    for line in sys.stdin:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        mid = msg["id"]
        method = msg["method"]
        if method == "initialize":
            res = {"protocolVersion": "2024-11-05", "capabilities": {}, "serverInfo": {"name": "fake", "version": "1"}}
        elif method == "tools/call":
            name = msg["params"]["name"]
            args = msg["params"]["arguments"]
            st = load_state()
            if name == "snapshot":
                els = [
                    {"role": "button", "label": "General", "id": "general", "frame": [16.0, 200.0, 360.0, 44.0], "app": "com.apple.Preferences", "layer": "app", "window": "UIWindow", "enabled": True}
                ]
                if st["alert_open"]:
                    els.extend([
                        {"role": "button", "label": "Allow Once", "frame": [60.0, 400.0, 270.0, 44.0], "app": "com.apple.springboard", "layer": "system", "window": "SBAlertWindow", "enabled": True},
                        {"role": "button", "label": "Don\u2019t Allow", "frame": [60.0, 450.0, 270.0, 44.0], "app": "com.apple.springboard", "layer": "system", "window": "SBAlertWindow", "enabled": True},
                    ])
                sc = {"schema": 1, "phone": args["phone"], "screen": [393.0, 852.0], "front": ["com.apple.Preferences"], "rot": 0, "locked": False, "overlay": st["alert_open"], "elements": els}
                res = {"content": [{"type": "text", "text": "ok"}], "structuredContent": sc}
            elif name == "tap":
                st["tapped"].append([args["x"], args["y"]])
                if st["alert_open"] and 450.0 <= args["y"] <= 494.0:
                    st["alert_open"] = False
                save_state(st)
                res = {"content": [{"type": "text", "text": "ok"}]}
            elif name == "drag":
                st["drag_calls"].append(args)
                save_state(st)
                res = {"content": [{"type": "text", "text": "ok"}]}
            elif name == "sim_screenshot":
                open(args["path"], "wb").write(make_png(1179, 2556))
                res = {"content": [{"type": "text", "text": args["path"]}]}
            elif name == "app_state":
                sc = {"schema": 1, "phone": args["phone"], "locked": False, "apps": [{"bundle_id": "com.apple.Preferences", "name": "Settings", "installed": True, "running": True, "processes": [{"pid": 42, "state": "foreground (inactive)"}]}]}
                res = {"content": [{"type": "text", "text": "ok"}], "structuredContent": sc}
            elif name == "app_list":
                sc = {"phone": args["phone"], "answer": "com.apple.Preferences                              System   Settings\nhost.exp.Exponent                                  User     Expo Go"}
                res = {"content": [{"type": "text", "text": "ok"}], "structuredContent": sc}
            elif name == "sim_locale":
                if "locale" in args:
                    st["locale_calls"].append({"languages": args["languages"], "locale": args["locale"]})
                    st["locale"] = f"languages: {','.join(args['languages'])}\nlocale: {args['locale']}"
                    save_state(st)
                    res = {"content": [{"type": "text", "text": "ok"}]}
                else:
                    res = {"content": [{"type": "text", "text": st["locale"]}], "structuredContent": {"locale": st["locale"]}}
            elif name == "sim_pasteboard":
                if args["action"] == "get":
                    res = {"content": [{"type": "text", "text": "copied-val"}], "structuredContent": {"text": "copied-val"}}
                else:
                    res = {"content": [{"type": "text", "text": "ok"}]}
            elif name == "type":
                if args.get("text") == "fail-secret":
                    res = {"isError": True, "content": [{"type": "text", "text": "raw leak fail-secret"}]}
                else:
                    res = {"content": [{"type": "text", "text": "ok"}]}
            elif name == "sim_shake":
                time.sleep(2.0)
                res = {"content": [{"type": "text", "text": "ok"}]}
            else:
                res = {"content": [{"type": "text", "text": "ok"}]}
        else:
            res = {}
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": mid, "result": res}) + "\n")
        sys.stdout.flush()
"#,
    );

    let mcp = McpClient::start(&script.path, &call(5000)).expect("mcp starts");
    let device = DeviceInfo {
        id: "x86sim:demo".into(),
        name: "demo".into(),
        platform: Platform::Ios,
        kind: DeviceKind::Simulator,
        backend: DeviceBackend::X86sim,
        os_version: Some("27.2".into()),
        booted: true,
    };
    let mut session = X86simSession::open("demo".into(), device, mcp, &call(5000)).expect("session opens");
    assert_eq!(session.scale(), 3.0);

    // `foreground (inactive)` (under a system alert) still reports the foreground app.
    let front = session.foreground_app(&call(5000)).unwrap().unwrap();
    assert_eq!((front.bundle_id.as_str(), front.pid), ("com.apple.Preferences", Some(42)));

    // Dismissing an alert matches curly apostrophe "Don\u{2019}t Allow" (not "Allow Once") and closes it.
    session.alert(AlertAction::Dismiss, &call(5000)).unwrap();
    // With no alert up, alert() fails cleanly instead of tapping an app button.
    let no_alert = session.alert(AlertAction::Dismiss, &call(300)).unwrap_err();
    assert_eq!(no_alert.code, DriverErrorCode::ElementNotFound);

    // Locale parses structured multi-line string and restores the simulator's original locale on None.
    let change1 = session.set_locale(Some("de-DE"), &call(5000)).unwrap();
    assert_eq!(change1.previous.as_deref(), Some("fr-CA"));
    let change2 = session.set_locale(None, &call(5000)).unwrap();
    assert_eq!(change2.previous.as_deref(), Some("de-DE"));

    // Drag forwards hold_ms to x86sim's drag tool.
    session
        .drag(&DragParams { from: Point { x: 10.0, y: 20.0 }, to: Point { x: 30.0, y: 40.0 }, hold_ms: 600, duration_ms: 400, target: None }, &call(5000))
        .unwrap();

    // Invalid location fails before hitting MCP.
    let bad_loc = session.set_location(&LocationParams { latitude: 95.0, longitude: 0.0 }, &call(5000)).unwrap_err();
    assert_eq!(bad_loc.code, DriverErrorCode::InvalidArgument);
    assert!(!bad_loc.delivered);

    let apps = session.list_apps(&call(5000)).unwrap();
    assert_eq!(apps.len(), 2);
    assert!(apps[0].system);
    assert_eq!(apps[1].bundle_id, "host.exp.Exponent");
    assert!(!apps[1].system);

    // Sensitive typing failures redact secret text.
    let err = session.type_text(&TypeParams { text: "fail-secret".into(), sensitive: true, key_delay_ms: None }, &call(5000)).unwrap_err();
    assert!(!err.message.contains("fail-secret"));
    assert!(err.delivered);

    // Pre-cancelled mutating calls must NOT report delivered=true.
    let token = CancelToken::default();
    token.cancel();
    let cancelled = Call::new("tap", Duration::from_secs(5), token);
    let err = session.tap(&TapParams { point: Point { x: 1.0, y: 1.0 }, target: None }, &cancelled).unwrap_err();
    assert_eq!(err.code, DriverErrorCode::Cancelled);
    assert!(!err.delivered);

    // Timeout on a slow MCP call returns Timeout AND the session respawns cleanly for subsequent calls.
    let err = session.shake(&call(120)).unwrap_err();
    assert_eq!(err.code, DriverErrorCode::Timeout);
    assert!(err.delivered);
    assert_eq!(session.read_clipboard(&call(5000)).unwrap(), "copied-val");

    // Verify fake state recorded expected locale restore and drag hold_ms.
    let st: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(script.dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(st["locale_calls"][1]["locale"], "fr_CA");
    assert_eq!(st["drag_calls"][0]["hold_ms"], 600);

    let _ = X86sim::default();
}
