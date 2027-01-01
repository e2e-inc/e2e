//! A live `MobileSession` backed by a persistent `x86sim mcp` process.

use super::mcp::McpClient;
use super::tree::{self, ConvertedSnapshot, X86Snapshot};
use crate::call::Call;
use crate::driver::MobileSession;
use crate::frames::{FrameTracker, PixelOrder, Pixels, Thumbnail};
use crate::settle::{BoundsTracker, Seen, wait_until_in_place};
use crate::types::*;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const SETTLE_POLL: Duration = Duration::from_millis(60);
const FOCUS_WAIT: Duration = Duration::from_millis(1500);
const FOCUS_POLL: Duration = Duration::from_millis(50);
const URL_OPEN_WAIT: Duration = Duration::from_secs(2);
const URL_OPEN_POLL: Duration = Duration::from_millis(100);
const ALERT_WAIT: Duration = Duration::from_secs(2);
const ALERT_POLL: Duration = Duration::from_millis(80);
const CLEANUP_BUDGET: Duration = Duration::from_secs(5);
const VIDEO_MAX_SECS: u64 = 3600;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[derive(Clone, Debug)]
struct SavedLocale {
    languages: Vec<String>,
    locale: String,
}

pub struct X86simSession {
    phone: String,
    device: DeviceInfo,
    mcp: McpClient,
    scale: f64,
    viewport: ViewportSize,
    original_locale: Option<SavedLocale>,
    video: Option<(PathBuf, Instant)>,
}

impl X86simSession {
    pub fn open(phone: String, device: DeviceInfo, mut mcp: McpClient, call: &Call) -> Outcome<Self> {
        let snap_val = mcp.call_tool("snapshot", json!({ "phone": phone, "json": true, "all": true }), call)?.into_structured("snapshot", call)?;
        let snap: X86Snapshot = serde_json::from_value(snap_val)
            .map_err(|error| DriverFailure::engine(format!("{}: could not parse initial x86sim snapshot: {error}", call.label())))?;
        let viewport = ViewportSize {
            width: if snap.screen[0] > 0.0 { snap.screen[0] } else { 393.0 },
            height: if snap.screen[1] > 0.0 { snap.screen[1] } else { 852.0 },
        };
        let scale = match probe_scale(&mut mcp, &phone, viewport, call) {
            Ok(scale) => scale,
            Err(failure) if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => return Err(failure),
            Err(_) => 3.0,
        };
        Ok(Self { phone, device, mcp, scale, viewport, original_locale: None, video: None })
    }

    pub fn device(&self) -> &DeviceInfo {
        &self.device
    }

    pub fn scale(&self) -> f64 {
        self.scale
    }

    fn read_snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<ConvertedSnapshot> {
        let started = Instant::now();
        let value = self.mcp.call_tool("snapshot", json!({ "phone": self.phone, "json": true, "all": true }), call)?.into_structured("snapshot", call)?;
        let parsed: X86Snapshot =
            serde_json::from_value(value).map_err(|error| DriverFailure::engine(format!("{}: could not parse x86sim snapshot: {error}", call.label())))?;
        let capture_ms = started.elapsed().as_secs_f64() * 1000.0;
        let converted = tree::convert(parsed, self.scale, params, capture_ms);
        if converted.raw.viewport.width > 0.0 && converted.raw.viewport.height > 0.0 {
            self.viewport = converted.raw.viewport;
        }
        Ok(converted)
    }

    fn capture_png(&mut self, call: &Call) -> Outcome<Vec<u8>> {
        capture_png_via(&mut self.mcp, &self.phone, call)
    }

    fn resolve_point(&mut self, fallback: Point, target: Option<&NodeTarget>, touches: u32, call: &Call) -> Outcome<Point> {
        let Some(target) = target else { return Ok(fallback) };
        let viewport = self.viewport;
        let tracker = BoundsTracker::new(viewport).for_touches(touches);
        let all = SnapshotParams { interactive_only: false, for_screenshot: None };
        let mut last_hit: Option<(Rect, Point)> = None;
        let hold = wait_until_in_place(tracker, call, || {
            let converted = self.read_snapshot(&all, call)?;
            let found = target.find(&converted.raw.nodes, converted.raw.app_bundle_id.as_deref());
            let seen = found.map(|node| {
                let mut seen = Seen::of(target, &converted.raw.nodes, node.index as usize);
                if let Some(Some(hit)) = converted.hit_points.get(node.index as usize) {
                    seen.at = Some(*hit);
                    last_hit = Some((node.rect, *hit));
                } else {
                    last_hit = None;
                }
                seen
            });
            Ok(seen)
        })?;

        if let Some((orig_rect, hit)) = last_hit {
            let dx = hold.rect.x - orig_rect.x;
            let dy = hold.rect.y - orig_rect.y;
            let shifted = Point { x: hit.x + dx, y: hit.y + dy };
            if viewport.contains(shifted) {
                return Ok(shifted);
            }
        }
        let visible = hold.rect.clip(&viewport.rect());
        Ok(if visible.is_empty() { hold.rect.center() } else { visible.center() })
    }

    fn read_app_state(&mut self, bundle_id: Option<&str>, call: &Call) -> Outcome<AppStateResponse> {
        let mut args = Map::new();
        args.insert("phone".into(), json!(self.phone));
        if let Some(id) = bundle_id {
            args.insert("bundle_id".into(), json!(id));
        }
        let value = self.mcp.call_tool("app_state", Value::Object(args), call)?.into_structured("app_state", call)?;
        serde_json::from_value(value).map_err(|error| DriverFailure::engine(format!("{}: could not parse x86sim app_state: {error}", call.label())))
    }

    fn raw_tap(&mut self, point: Point, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("tap", json!({ "phone": self.phone, "x": point.x, "y": point.y, "after": "none" }), call)?
            .into_text("tap", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn wait_for_focus(&mut self, target: Option<&NodeTarget>, call: &Call) -> Outcome<()> {
        let deadline = Instant::now() + FOCUS_WAIT.min(call.remaining());
        let all = SnapshotParams { interactive_only: false, for_screenshot: None };
        loop {
            let snap = self.read_snapshot(&all, call).map_err(DriverFailure::delivered)?;
            let focused = match target {
                Some(target) => target.find(&snap.raw.nodes, snap.raw.app_bundle_id.as_deref()).is_some_and(|n| n.focused),
                None => snap.raw.nodes.iter().any(|n| n.focused && n.editable == Some(true)),
            };
            if focused || Instant::now() >= deadline {
                return Ok(());
            }
            call.wait(FOCUS_POLL.min(deadline.saturating_duration_since(Instant::now()))).map_err(DriverFailure::delivered)?;
        }
    }

    fn send_type(&mut self, text: &str, clear: bool, sensitive: bool, key_delay_ms: Option<u32>, call: &Call) -> Outcome<()> {
        if let Some(delay) = key_delay_ms.filter(|&ms| ms > 0) {
            if clear {
                self.send_type_chunk("", true, sensitive, true, call)?;
            }
            let mut chars = text.chars().peekable();
            while let Some(ch) = chars.next() {
                let mut buf = [0u8; 4];
                let slice = ch.encode_utf8(&mut buf);
                self.send_type_chunk(slice, false, sensitive, true, call)?;
                if chars.peek().is_some() {
                    call.wait(Duration::from_millis(delay.into())).map_err(|f| redact(f, sensitive).delivered())?;
                }
            }
            return Ok(());
        }
        self.send_type_chunk(text, clear, sensitive, sensitive, call)
    }

    fn send_type_chunk(&mut self, text: &str, clear: bool, sensitive: bool, use_keys: bool, call: &Call) -> Outcome<()> {
        let mut args = Map::new();
        args.insert("phone".into(), json!(self.phone));
        args.insert("text".into(), json!(text));
        args.insert("after".into(), json!("none"));
        if clear {
            args.insert("clear".into(), json!(true));
        }
        // Sensitive text goes as key events rather than pasteboard and never appears in error messages.
        if use_keys {
            args.insert("keys".into(), json!(true));
        }
        let result = self.mcp.call_tool_mutating("type", Value::Object(args), call).map_err(|failure| redact(failure, sensitive))?;
        if result.is_error {
            let failure = if sensitive {
                DriverFailure::engine(format!("{}: x86sim type failed", call.label()))
            } else {
                let reason = result.text.trim();
                DriverFailure::engine(format!("{}: {}", call.label(), if reason.is_empty() { "x86sim type failed" } else { reason }))
            };
            return Err(failure.delivered());
        }
        Ok(())
    }

    fn read_locale(&mut self, call: &Call) -> Outcome<Option<SavedLocale>> {
        let res = self.mcp.call_tool("sim_locale", json!({ "phone": self.phone }), call)?;
        if res.is_error {
            return Err(DriverFailure::engine(format!("{}: {}", call.label(), res.text.trim())));
        }
        let raw = res.structured.as_ref().and_then(|v| v.get("locale").and_then(Value::as_str)).unwrap_or(&res.text);
        Ok(parse_locale_text(raw))
    }

    fn find_alert_buttons(&mut self, call: &Call) -> Outcome<Option<(ConvertedSnapshot, Vec<usize>)>> {
        let converted = self.read_snapshot(&SnapshotParams { interactive_only: false, for_screenshot: None }, call)?;
        let mut indices = Vec::new();
        for (i, node) in converted.raw.nodes.iter().enumerate() {
            if node.role != "Button" || !node.hittable {
                continue;
            }
            let layer = converted.layers.get(i).map(String::as_str).unwrap_or("");
            let is_system_alert = converted.overlay && layer == "system";
            let is_alert_window = node.window_id.as_deref().is_some_and(|w| w.contains("Alert") || w.contains("Modal"));
            if is_system_alert || is_alert_window {
                indices.push(i);
            }
        }
        if indices.is_empty() { Ok(None) } else { Ok(Some((converted, indices))) }
    }
}

fn redact(mut failure: DriverFailure, sensitive: bool) -> DriverFailure {
    if sensitive {
        failure.message = "typing sensitive text failed".into();
        failure.hint = None;
    }
    failure
}

fn probe_scale(mcp: &mut McpClient, phone: &str, viewport: ViewportSize, call: &Call) -> Outcome<f64> {
    let png = capture_png_via(mcp, phone, call)?;
    let (width, height) = png_dimensions(&png, call)?;
    let logical = viewport.width.max(viewport.height);
    let physical = f64::from(width.max(height));
    if logical <= 0.0 {
        return Ok(3.0);
    }
    let ratio = (physical / logical * 2.0).round() / 2.0;
    Ok(if ratio >= 1.0 { ratio } else { 1.0 })
}

fn capture_png_via(mcp: &mut McpClient, phone: &str, call: &Call) -> Outcome<Vec<u8>> {
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let guard = TempFileGuard(std::env::temp_dir().join(format!("e2e-x86sim-shot-{}-{seq}.png", std::process::id())));
    let path_str = guard.0.to_string_lossy().into_owned();
    mcp.call_tool("sim_screenshot", json!({ "phone": phone, "path": path_str }), call)?.into_text("sim_screenshot", call)?;
    let bytes = std::fs::read(&guard.0)
        .map_err(|error| DriverFailure::engine(format!("{}: could not read screenshot {}: {error}", call.label(), guard.0.display())))?;
    if !bytes.starts_with(PNG_SIGNATURE) {
        return Err(DriverFailure::engine(format!("{}: x86sim returned invalid PNG data", call.label())));
    }
    Ok(bytes)
}

fn png_dimensions(data: &[u8], call: &Call) -> Outcome<(u32, u32)> {
    let err = || DriverFailure::engine(format!("{}: x86sim screenshot PNG header is truncated", call.label()));
    let u32_at = |at: usize| data.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]])).ok_or_else(err);
    Ok((u32_at(16)?, u32_at(20)?))
}

fn decode_thumbnail(image: &[u8], call: &Call) -> Outcome<Thumbnail> {
    let strange = |error: png::DecodingError| DriverFailure::engine(format!("{}: could not decode x86sim screenshot: {error}", call.label()));
    let mut decoder = png::Decoder::new(std::io::Cursor::new(image));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().map_err(strange)?;
    let mut data = vec![0; reader.output_buffer_size().unwrap_or_default()];
    let info = reader.next_frame(&mut data).map_err(strange)?;
    if info.color_type != png::ColorType::Rgba {
        return Err(DriverFailure::engine(format!("{}: unexpected PNG color format", call.label())));
    }
    Thumbnail::from_pixels(Pixels {
        data: &data,
        width: info.width as usize,
        height: info.height as usize,
        stride: info.width as usize * 4,
        order: PixelOrder::Rgba,
    })
}

#[derive(Debug, Deserialize)]
struct AppStateResponse {
    #[serde(default)]
    apps: Vec<AppStateEntry>,
    #[serde(default)]
    locked: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct AppStateEntry {
    bundle_id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    running: bool,
    #[serde(default)]
    processes: Vec<AppStateProc>,
}

#[derive(Debug, Deserialize)]
struct AppStateProc {
    pid: u32,
    state: String,
}

#[derive(Debug, Deserialize)]
struct ListAppsResponse {
    #[serde(default)]
    apps: std::collections::BTreeMap<String, ListAppRecord>,
}

#[derive(Debug, Deserialize)]
struct ListAppRecord {
    #[serde(rename = "ApplicationType", default)]
    application_type: Option<String>,
    #[serde(rename = "CFBundleDisplayName", default)]
    display_name: Option<String>,
    #[serde(rename = "CFBundleName", default)]
    bundle_name: Option<String>,
    #[serde(rename = "CFBundleShortVersionString", default)]
    short_version: Option<String>,
    #[serde(rename = "CFBundleVersion", default)]
    bundle_version: Option<String>,
}

impl MobileSession for X86simSession {
    fn close(&mut self, _call: &Call) -> Outcome<()> {
        if self.video.take().is_some() {
            let cleanup = Call::new("stopVideo", CLEANUP_BUDGET, crate::call::CancelToken::default());
            let _ = self.mcp.call_tool("sim_record_video", json!({ "phone": self.phone, "action": "stop" }), &cleanup);
        }
        self.mcp.shutdown();
        Ok(())
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        let Some(bundle_id) = params.bundle_id.as_deref() else {
            let Some(url) = params.url.as_deref() else {
                return Err(DriverFailure::invalid_argument(format!("{}: provide bundleId or url", call.label())));
            };
            self.mcp
                .call_tool_mutating("open_url", json!({ "phone": self.phone, "url": url, "after": "none" }), call)?
                .into_text("open_url", call)
                .map_err(DriverFailure::delivered)?;
            let deadline = Instant::now() + URL_OPEN_WAIT.min(call.remaining());
            loop {
                if let Some(front) = self.foreground_app(call).map_err(DriverFailure::delivered)? {
                    return Ok(front);
                }
                if Instant::now() >= deadline {
                    return Err(DriverFailure::engine(format!("{}: no app came to the front for {url}", call.label())).delivered());
                }
                call.wait(URL_OPEN_POLL.min(deadline.saturating_duration_since(Instant::now()))).map_err(DriverFailure::delivered)?;
            }
        };

        let mut terminated = false;
        if params.relaunch {
            self.mcp
                .call_tool_mutating("app_terminate", json!({ "phone": self.phone, "bundle_id": bundle_id, "after": "none" }), call)?
                .into_text("app_terminate", call)
                .map_err(DriverFailure::delivered)?;
            terminated = true;
        }

        let mut args = Map::new();
        args.insert("phone".into(), json!(self.phone));
        args.insert("bundle_id".into(), json!(bundle_id));
        args.insert("after".into(), json!("none"));
        if !params.arguments.is_empty() {
            args.insert("args".into(), json!(params.arguments));
        }
        if !params.environment.is_empty() {
            args.insert("env".into(), json!(params.environment));
        }

        let launch = self.mcp.call_tool_mutating("app_launch", Value::Object(args), call)?;
        if launch.is_error {
            let reason = launch.text.trim();
            if reason.contains("not installed") || reason.contains("No such") {
                let failure = DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{}: {reason}", call.label()));
                return Err(if terminated { failure.delivered() } else { failure });
            }
            return Err(DriverFailure::engine(format!("{}: {reason}", call.label())).delivered());
        }

        if let Some(url) = params.url.as_deref() {
            self.mcp
                .call_tool_mutating("open_url", json!({ "phone": self.phone, "url": url, "after": "none" }), call)?
                .into_text("open_url", call)
                .map_err(DriverFailure::delivered)?;
        }

        let state = match self.read_app_state(Some(bundle_id), call) {
            Ok(state) => Some(state),
            Err(failure) if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => return Err(failure.delivered()),
            Err(_) => None,
        };
        let entry = state.as_ref().and_then(|s| s.apps.iter().find(|a| a.bundle_id == bundle_id));
        let pid = entry.and_then(|a| a.processes.first()).map(|p| p.pid);
        let name = entry.and_then(|a| a.name.clone());
        Ok(ForegroundAppInfo { bundle_id: bundle_id.to_owned(), name, pid })
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("app_terminate", json!({ "phone": self.phone, "bundle_id": bundle_id, "after": "none" }), call)?
            .into_text("app_terminate", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let app_path = Path::new(&params.path);
        if !app_path.exists() {
            return Err(DriverFailure::invalid_argument(format!("{}: {} does not exist", call.label(), params.path)));
        }
        let target_bundle_id = params.bundle_id.clone().or_else(|| read_xml_bundle_id(app_path));
        if params.reinstall
            && let Some(bundle_id) = target_bundle_id.as_deref()
        {
            self.mcp
                .call_tool_mutating("app_uninstall", json!({ "phone": self.phone, "bundle_id": bundle_id }), call)?
                .into_text("app_uninstall", call)
                .map_err(DriverFailure::delivered)?;
        }

        let before: std::collections::HashSet<String> = self.list_apps(call)?.into_iter().map(|a| a.bundle_id).collect();
        let out = self
            .mcp
            .call_tool_mutating("app_install", json!({ "phone": self.phone, "path": params.path }), call)?
            .into_text("app_install", call)
            .map_err(DriverFailure::delivered)?;

        let after = self.list_apps(call).map_err(DriverFailure::delivered)?;
        if let Some(bundle_id) = target_bundle_id.as_deref()
            && let Some(found) = after.iter().find(|a| a.bundle_id == bundle_id)
        {
            return Ok(found.clone());
        }
        if let Some(found) = after.iter().find(|a| !before.contains(&a.bundle_id)) {
            return Ok(found.clone());
        }
        // `x86sim install` prints `install <path> (<bundle.id>): ok`.
        if let Some(bundle_id) = parse_installed_bundle_id(&out) {
            if let Some(found) = after.iter().find(|a| a.bundle_id == bundle_id) {
                return Ok(found.clone());
            }
            return Ok(InstalledAppInfo { bundle_id: bundle_id.to_owned(), name: None, version: None, system: false });
        }
        Err(DriverFailure::engine(format!("{}: app installed but its bundle id could not be determined", call.label())).delivered())
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        let installed = self.list_apps(call)?.iter().any(|a| a.bundle_id == bundle_id);
        if !installed {
            return Ok(false);
        }
        self.mcp
            .call_tool_mutating("app_uninstall", json!({ "phone": self.phone, "bundle_id": bundle_id }), call)?
            .into_text("app_uninstall", call)
            .map_err(DriverFailure::delivered)?;
        Ok(true)
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        let value = self.mcp.call_tool("app_list", json!({ "phone": self.phone }), call)?.into_structured("app_list", call)?;
        if let Some(answer) = value.get("answer").and_then(Value::as_str) {
            return Ok(parse_app_list_text(answer));
        }
        let parsed: ListAppsResponse =
            serde_json::from_value(value).map_err(|error| DriverFailure::engine(format!("{}: could not parse x86sim app_list: {error}", call.label())))?;
        Ok(parsed
            .apps
            .into_iter()
            .map(|(bundle_id, rec)| InstalledAppInfo {
                bundle_id,
                name: rec.display_name.or(rec.bundle_name),
                version: rec.short_version.or(rec.bundle_version),
                system: rec.application_type.as_deref() == Some("System"),
            })
            .collect())
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let state = self.read_app_state(None, call)?;
        let is_front = |p: &&AppStateProc| p.state.starts_with("foreground") || p.state == "busy";
        let front = state.apps.iter().find(|app| {
            app.running && app.bundle_id != "com.apple.InputUI" && app.bundle_id != "com.apple.springboard" && app.processes.iter().any(|p| is_front(&p))
        });
        Ok(front.map(|app| ForegroundAppInfo {
            bundle_id: app.bundle_id.clone(),
            name: app.name.clone(),
            pid: app.processes.iter().find(is_front).map(|p| p.pid),
        }))
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        Ok(self.read_snapshot(params, call)?.raw)
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let mut status_bar_overridden = false;
        if params.normalize_status_bar {
            match self.mcp.call_tool(
                "sim_status_bar",
                json!({
                    "phone": self.phone,
                    "action": "override",
                    "time": "9:41",
                    "dataNetwork": "wifi",
                    "wifiMode": "active",
                    "wifiBars": 3,
                    "cellularMode": "active",
                    "cellularBars": 4,
                    "batteryState": "charged",
                    "batteryLevel": 100
                }),
                call,
            ) {
                Ok(res) if !res.is_error => status_bar_overridden = true,
                Err(failure) if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled) => return Err(failure),
                _ => {}
            }
        }
        let png = self.capture_png(call);
        if status_bar_overridden {
            let cleanup = call.cleanup(CLEANUP_BUDGET);
            let _ = self.mcp.call_tool("sim_status_bar", json!({ "phone": self.phone, "action": "clear" }), &cleanup);
        }
        let data = png?;
        let (width, height) = png_dimensions(&data, call)?;
        let scale = if self.viewport.width > 0.0 {
            let ratio = (f64::from(width.max(height)) / self.viewport.width.max(self.viewport.height) * 2.0).round() / 2.0;
            if ratio >= 1.0 {
                self.scale = ratio;
                ratio
            } else {
                self.scale
            }
        } else {
            self.scale
        };
        Ok(ScreenshotResult { data, width, height, scale })
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let started = Instant::now();
        let quiet = Duration::from_millis(params.quiet_ms.into());
        let limit = Duration::from_millis(params.timeout_ms.into());
        let mut tracker = FrameTracker::new(quiet);
        let mut frames = 0u32;
        loop {
            let began = Instant::now();
            let png = self.capture_png(call)?;
            let ended = Instant::now();
            frames += 1;
            let thumb = decode_thumbnail(&png, call)?;
            if tracker.observe(thumb, began, ended) {
                return Ok(SettleResult { settled: true, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames });
            }
            if started.elapsed() >= limit {
                return Ok(SettleResult { settled: false, waited_ms: started.elapsed().as_secs_f64() * 1000.0, frames });
            }
            let pace = SETTLE_POLL.saturating_sub(began.elapsed()).min(limit.saturating_sub(started.elapsed()));
            if !pace.is_zero() {
                call.wait(pace)?;
            }
        }
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let point = self.resolve_point(params.point, params.target.as_ref(), 1, call)?;
        self.raw_tap(point, call)
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let point = self.resolve_point(params.point, params.target.as_ref(), params.count, call)?;
        for _ in 0..params.count.max(1) {
            self.raw_tap(point, call)?;
        }
        Ok(())
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let point = self.resolve_point(params.point, params.target.as_ref(), 1, call)?;
        self.mcp
            .call_tool_mutating("long_press", json!({ "phone": self.phone, "x": point.x, "y": point.y, "ms": params.duration_ms, "after": "none" }), call)?
            .into_text("long_press", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating(
                "swipe",
                json!({
                    "phone": self.phone,
                    "x1": params.from.x,
                    "y1": params.from.y,
                    "x2": params.to.x,
                    "y2": params.to.y,
                    "ms": params.duration_ms,
                    "after": "none"
                }),
                call,
            )?
            .into_text("swipe", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = self.resolve_point(params.from, params.target.as_ref(), 1, call)?;
        self.mcp
            .call_tool_mutating(
                "drag",
                json!({
                    "phone": self.phone,
                    "from": format!("{},{}", from.x, from.y),
                    "to": format!("{},{}", params.to.x, params.to.y),
                    "hold_ms": params.hold_ms,
                    "ms": params.duration_ms,
                    "after": "none"
                }),
                call,
            )?
            .into_text("drag", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let point = self.resolve_point(params.point, params.target.as_ref(), 1, call)?;
        self.raw_tap(point, call)?;
        self.wait_for_focus(params.target.as_ref(), call)?;
        self.send_type(&params.text, true, params.sensitive, params.key_delay_ms, call)
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        self.send_type(&params.text, false, params.sensitive, params.key_delay_ms, call)
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        let key = match params.key {
            Key::Enter => "return",
            Key::Backspace | Key::Delete => "delete",
            Key::Tab => "tab",
            Key::Escape => "escape",
            Key::ArrowUp => "up",
            Key::ArrowDown => "down",
            Key::ArrowLeft => "left",
            Key::ArrowRight => "right",
        };
        self.mcp
            .call_tool_mutating("key", json!({ "phone": self.phone, "key": key, "after": "none" }), call)?
            .into_text("key", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_keyboard", json!({ "phone": self.phone, "keyboard": "software", "action": "off", "after": "none" }), call)?
            .into_text("sim_keyboard", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_button", json!({ "phone": self.phone, "name": "home" }), call)?
            .into_text("sim_button", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        let name = match button {
            HardwareButton::VolumeUp => "volup",
            HardwareButton::VolumeDown => "voldown",
            HardwareButton::Power => "lock",
        };
        self.mcp
            .call_tool_mutating("sim_button", json!({ "phone": self.phone, "name": name }), call)?
            .into_text("sim_button", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        match key {
            RemoteKey::Up | RemoteKey::Down | RemoteKey::Left | RemoteKey::Right => {
                let k = match key {
                    RemoteKey::Up => "up",
                    RemoteKey::Down => "down",
                    RemoteKey::Left => "left",
                    RemoteKey::Right => "right",
                    _ => unreachable!(),
                };
                self.mcp
                    .call_tool_mutating("key", json!({ "phone": self.phone, "key": k, "after": "none" }), call)?
                    .into_text("key", call)
                    .map_err(DriverFailure::delivered)?;
            }
            RemoteKey::Select | RemoteKey::Back | RemoteKey::Menu | RemoteKey::Home | RemoteKey::PlayPause => {
                let name = match key {
                    RemoteKey::Select => "select",
                    RemoteKey::Back => "back",
                    RemoteKey::Menu => "menu",
                    RemoteKey::Home => "tv",
                    RemoteKey::PlayPause => "playpause",
                    _ => unreachable!(),
                };
                self.mcp
                    .call_tool_mutating("sim_button", json!({ "phone": self.phone, "name": name }), call)?
                    .into_text("sim_button", call)
                    .map_err(DriverFailure::delivered)?;
            }
            _ => {
                return Err(DriverFailure::unsupported(format!("{}: x86sim does not support remote key {key:?}", call.label())));
            }
        }
        Ok(())
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let deadline = Instant::now() + ALERT_WAIT.min(call.remaining());
        let no_alert = || DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: no alert is on screen", call.label()));
        let (converted, button_indices) = loop {
            if let Some(found) = self.find_alert_buttons(call)? {
                break found;
            }
            if Instant::now() >= deadline {
                return Err(no_alert());
            }
            if let Err(failure) = call.wait(ALERT_POLL.min(deadline.saturating_duration_since(Instant::now()))) {
                return Err(if failure.code == DriverErrorCode::Timeout { no_alert() } else { failure });
            }
        };

        let labels: Vec<&str> = button_indices.iter().map(|&i| converted.raw.nodes[i].label.as_deref().unwrap_or("")).collect();
        let frames: Vec<Rect> = button_indices.iter().map(|&i| converted.raw.nodes[i].rect).collect();
        let picked = alert_button(&labels, action).or_else(|| alert_button_by_place(&frames, action));
        let Some(pos) = picked else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: no matching alert button is on screen", call.label())));
        };
        let node_idx = button_indices[pos];
        let point = converted.hit_points.get(node_idx).copied().flatten().unwrap_or_else(|| converted.raw.nodes[node_idx].rect.center());
        self.raw_tap(point, call)?;

        let close_deadline = Instant::now() + ALERT_WAIT.min(call.remaining());
        while Instant::now() < close_deadline {
            if self.find_alert_buttons(call).map_err(DriverFailure::delivered)?.is_none() {
                return Ok(());
            }
            call.wait(ALERT_POLL.min(close_deadline.saturating_duration_since(Instant::now()))).map_err(DriverFailure::delivered)?;
        }
        Ok(())
    }

    fn shake(&mut self, call: &Call) -> Outcome<()> {
        self.mcp.call_tool_mutating("sim_shake", json!({ "phone": self.phone }), call)?.into_text("sim_shake", call).map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_system", json!({ "phone": self.phone, "action": "lock" }), call)?
            .into_text("sim_system", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_system", json!({ "phone": self.phone, "action": "unlock" }), call)?
            .into_text("sim_system", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn is_locked(&mut self, call: &Call) -> Outcome<bool> {
        let state = self.read_app_state(None, call)?;
        if let Some(locked) = state.locked {
            return Ok(locked);
        }
        let value = self.mcp.call_tool("snapshot", json!({ "phone": self.phone, "json": true }), call)?.into_structured("snapshot", call)?;
        let snap: X86Snapshot = serde_json::from_value(value)
            .map_err(|error| DriverFailure::engine(format!("{}: could not parse snapshot for lock state: {error}", call.label())))?;
        Ok(snap.locked.unwrap_or(false))
    }

    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let service = match params.permission {
            Permission::All => "all",
            Permission::Camera => "camera",
            Permission::Microphone => "microphone",
            Permission::Photos => "photos",
            Permission::Contacts => "contacts",
            Permission::Calendar => "calendar",
            Permission::Location => "location-always",
            Permission::Reminders => "reminders",
            Permission::Motion => "motion",
            Permission::Siri => "siri",
            Permission::MediaLibrary => "media-library",
            Permission::Notifications => {
                return Err(DriverFailure::unsupported(format!("{}: x86sim sim_privacy does not support notifications", call.label())));
            }
        };
        let action = match params.state {
            PermissionState::Grant => "grant",
            PermissionState::Deny => "revoke",
            PermissionState::Reset => "reset",
        };
        if !self.list_apps(call)?.iter().any(|app| app.bundle_id == params.bundle_id) {
            return Err(DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{}: {} is not installed", call.label(), params.bundle_id)));
        }
        let res = self.mcp.call_tool_mutating(
            "sim_privacy",
            json!({ "phone": self.phone, "action": action, "service": service, "bundle_id": params.bundle_id }),
            call,
        )?;
        if res.is_error {
            let reason = res.text.trim();
            let code =
                if reason.contains("not installed") || reason.contains("No such") { DriverErrorCode::AppNotInstalled } else { DriverErrorCode::EngineFailure };
            return Err(DriverFailure::new(code, format!("{}: {reason}", call.label())).delivered());
        }
        Ok(())
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        if !params.latitude.is_finite() || !(-90.0..=90.0).contains(&params.latitude) {
            return Err(DriverFailure::invalid_argument(format!("{}: latitude must be between -90 and 90", call.label())));
        }
        if !params.longitude.is_finite() || !(-180.0..=180.0).contains(&params.longitude) {
            return Err(DriverFailure::invalid_argument(format!("{}: longitude must be between -180 and 180", call.label())));
        }
        self.mcp
            .call_tool_mutating("sim_location", json!({ "phone": self.phone, "action": "set", "lat": params.latitude, "lon": params.longitude }), call)?
            .into_text("sim_location", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_location", json!({ "phone": self.phone, "action": "clear" }), call)?
            .into_text("sim_location", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        let value = match appearance {
            Appearance::Light => "light",
            Appearance::Dark => "dark",
        };
        self.mcp
            .call_tool_mutating("sim_ui", json!({ "phone": self.phone, "setting": "appearance", "value": value }), call)?
            .into_text("sim_ui", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let current = self.read_locale(call)?;
        if self.original_locale.is_none() {
            self.original_locale = current.clone();
        }
        let previous = current.as_ref().map(|saved| saved.locale.replace('_', "-"));

        let (languages, apple_locale) = match locale {
            Some(tag) => (vec![tag.to_owned()], tag.replace('-', "_")),
            None => match self.original_locale.clone() {
                Some(orig) => (orig.languages, orig.locale),
                None => (vec!["en-US".to_owned()], "en_US".to_owned()),
            },
        };

        self.mcp
            .call_tool_mutating("sim_locale", json!({ "phone": self.phone, "languages": languages, "locale": apple_locale, "wait": true }), call)?
            .into_text("sim_locale", call)
            .map_err(DriverFailure::delivered)?;
        Ok(LocaleChange { previous })
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        let set = match orientation {
            Orientation::Portrait => "portrait",
            Orientation::PortraitUpsideDown => "portraitUpsideDown",
            Orientation::LandscapeLeft => "landscapeLeft",
            Orientation::LandscapeRight => "landscapeRight",
        };
        self.mcp
            .call_tool_mutating("sim_orientation", json!({ "phone": self.phone, "set": set }), call)?
            .into_text("sim_orientation", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn fold(&mut self, pose: FoldPose, call: &Call) -> Outcome<()> {
        let pose_str = match pose {
            FoldPose::Closed => "closed",
            FoldPose::HalfOpen => "half-portrait",
            FoldPose::Open => "open",
        };
        self.mcp
            .call_tool_mutating("sim_fold", json!({ "phone": self.phone, "pose": pose_str }), call)?
            .into_text("sim_fold", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn biometric(&mut self, params: &BiometricParams, call: &Call) -> Outcome<()> {
        let kind = match params.sensor {
            BiometricSensor::FaceId => "face",
            BiometricSensor::TouchId => "touch",
            BiometricSensor::Fingerprint => {
                return Err(DriverFailure::unsupported(format!("{}: iOS simulators do not support fingerprint sensor", call.label())));
            }
        };
        let action = match params.result {
            BiometricMatch::Match => "match",
            BiometricMatch::Nonmatch => "nomatch",
        };
        self.mcp
            .call_tool_mutating("sim_biometric", json!({ "phone": self.phone, "kind": kind, "action": action }), call)?
            .into_text("sim_biometric", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn enroll_biometric(&mut self, params: &EnrollBiometricParams, call: &Call) -> Outcome<()> {
        let kind = match params.sensor {
            BiometricSensor::FaceId => "face",
            BiometricSensor::TouchId => "touch",
            BiometricSensor::Fingerprint => {
                return Err(DriverFailure::unsupported(format!("{}: iOS simulators do not support fingerprint sensor", call.label())));
            }
        };
        let action = if params.enrolled { "enroll" } else { "unenroll" };
        self.mcp
            .call_tool_mutating("sim_biometric", json!({ "phone": self.phone, "kind": kind, "action": action }), call)?
            .into_text("sim_biometric", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn clear_keychain(&mut self, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_keychain_reset", json!({ "phone": self.phone }), call)?
            .into_text("sim_keychain_reset", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        let res = self.mcp.call_tool("sim_pasteboard", json!({ "phone": self.phone, "action": "get" }), call)?;
        if res.is_error {
            return Err(DriverFailure::engine(format!("{}: {}", call.label(), res.text.trim())));
        }
        if let Some(text) = res.structured.as_ref().and_then(|v| v.get("text").and_then(Value::as_str)) {
            return Ok(text.to_owned());
        }
        Ok(res.text)
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        self.mcp
            .call_tool_mutating("sim_pasteboard", json!({ "phone": self.phone, "action": "set", "text": text }), call)?
            .into_text("sim_pasteboard", call)
            .map_err(DriverFailure::delivered)?;
        Ok(())
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        if self.video.is_some() {
            return Err(DriverFailure::invalid_argument(format!("{}: a video recording is already running", call.label())));
        }
        self.mcp
            .call_tool_mutating("sim_record_video", json!({ "phone": self.phone, "action": "start", "path": params.path, "max_secs": VIDEO_MAX_SECS }), call)?
            .into_text("sim_record_video", call)
            .map_err(DriverFailure::delivered)?;
        self.video = Some((PathBuf::from(&params.path), Instant::now()));
        Ok(())
    }

    fn stop_video(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        let Some((path, started)) = self.video.clone() else {
            return Err(DriverFailure::invalid_argument(format!("{}: no video recording is running", call.label())));
        };
        let res = self.mcp.call_tool_mutating("sim_record_video", json!({ "phone": self.phone, "action": "stop" }), call)?;
        self.video = None;
        if res.is_error {
            return Err(DriverFailure::engine(format!("{}: {}", call.label(), res.text.trim())).delivered());
        }
        let duration_ms =
            res.structured.as_ref().and_then(|v| v.get("duration_ms").and_then(Value::as_f64)).unwrap_or_else(|| started.elapsed().as_secs_f64() * 1000.0);
        Ok(VideoStopResult { path: path.to_string_lossy().into_owned(), duration_ms })
    }
}

impl Drop for X86simSession {
    fn drop(&mut self) {
        let _ = self.close(&Call::new("closeSession", CLEANUP_BUDGET, crate::call::CancelToken::default()));
    }
}

/// Normalizes typographic apostrophes (U+2019 in iOS "Don't Allow") and matches standard iOS alert buttons.
fn plain_label(label: &str) -> String {
    label.trim().replace('\u{2019}', "'").to_lowercase()
}

fn alert_button(labels: &[&str], action: AlertAction) -> Option<usize> {
    const ACCEPTS: [&str; 9] = ["allow while using app", "allow full access", "allow", "ok", "open", "continue", "yes", "install", "allow once"];
    const REFUSES: [&str; 11] = ["don't allow", "cancel", "not now", "no", "close", "ask app not to track", "deny", "later", "dismiss", "decline", "skip"];
    let labels: Vec<String> = labels.iter().map(|label| plain_label(label)).collect();
    let named = |known: &[&str]| known.iter().find_map(|known| labels.iter().position(|label| label == known));
    let refuses = |label: &String| REFUSES.contains(&label.as_str()) || label.starts_with("don't ") || label.starts_with("ask app not to");
    match action {
        AlertAction::Accept => named(&ACCEPTS).or_else(|| labels.iter().any(refuses).then(|| labels.iter().position(|label| !refuses(label))).flatten()),
        AlertAction::Dismiss => named(&REFUSES).or_else(|| labels.iter().position(refuses)),
    }
}

fn alert_button_by_place(frames: &[Rect], action: AlertAction) -> Option<usize> {
    let first = frames.first()?;
    let row = frames.iter().all(|frame| (frame.y - first.y).abs() < 1.0);
    let buttons = frames.iter().enumerate();
    let chosen = match (action, row) {
        (AlertAction::Accept, true) => buttons.max_by(|(_, a), (_, b)| a.x.total_cmp(&b.x)),
        (AlertAction::Dismiss, true) => buttons.min_by(|(_, a), (_, b)| a.x.total_cmp(&b.x)),
        (AlertAction::Accept, false) => buttons.min_by(|(_, a), (_, b)| a.y.total_cmp(&b.y)),
        (AlertAction::Dismiss, false) => buttons.max_by(|(_, a), (_, b)| a.y.total_cmp(&b.y)),
    };
    chosen.map(|(at, _)| at)
}

fn parse_app_list_text(text: &str) -> Vec<InstalledAppInfo> {
    text.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let mut parts = trimmed.split_whitespace();
            let bundle_id = parts.next()?.to_owned();
            let kind = parts.next().unwrap_or("");
            let rest: Vec<&str> = parts.collect();
            let name = (!rest.is_empty()).then(|| rest.join(" "));
            Some(InstalledAppInfo { bundle_id, name, version: None, system: kind.eq_ignore_ascii_case("System") })
        })
        .collect()
}

fn parse_installed_bundle_id(output: &str) -> Option<&str> {
    let open = output.rfind('(')?;
    let close = output[open + 1..].find(')')?;
    let candidate = output[open + 1..open + 1 + close].trim();
    if candidate.contains('.') && !candidate.contains(' ') { Some(candidate) } else { None }
}

fn read_xml_bundle_id(app_path: &Path) -> Option<String> {
    let content = std::fs::read_to_string(app_path.join("Info.plist")).ok()?;
    let key_idx = content.find("<key>CFBundleIdentifier</key>")?;
    let after_key = &content[key_idx + "<key>CFBundleIdentifier</key>".len()..];
    let start = after_key.find("<string>")? + "<string>".len();
    let end = after_key[start..].find("</string>")?;
    let id = after_key[start..start + end].trim();
    (!id.is_empty()).then(|| id.to_owned())
}

fn parse_locale_text(text: &str) -> Option<SavedLocale> {
    let mut languages = Vec::new();
    let mut locale = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("languages:") {
            languages = rest.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect();
        } else if let Some(rest) = trimmed.strip_prefix("locale:") {
            let val = rest.trim();
            if !val.is_empty() {
                locale = Some(val.to_owned());
            }
        }
    }
    let locale = locale.or_else(|| {
        let trimmed = text.trim();
        (!trimmed.is_empty() && !trimmed.contains('\n') && !trimmed.contains(':')).then(|| trimmed.to_owned())
    })?;
    if languages.is_empty() {
        languages.push(locale.replace('_', "-"));
    }
    Some(SavedLocale { languages, locale })
}
