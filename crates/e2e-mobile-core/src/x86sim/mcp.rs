//! Finding the `x86sim` binary, running one-shot CLI commands, and speaking JSON-RPC 2.0 to a persistent `x86sim mcp` process.

use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::ffi::OsStr;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

const POLL_SLICE: Duration = Duration::from_millis(25);
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(50);
const SHUTDOWN_WAIT: Duration = Duration::from_millis(300);

/// Locates the `x86sim` executable: `X86SIM_BIN`, `PATH`, `~/.local/bin/x86sim`, or `~/.local/share/x86sim/x86sim.AppImage`.
pub fn find_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("X86SIM_BIN").filter(|value| !value.is_empty()) {
        let path = PathBuf::from(explicit);
        return is_executable(&path).then_some(path);
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("x86sim");
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    let home = std::env::home_dir()?;
    for rel in [".local/bin/x86sim", ".local/share/x86sim/x86sim.AppImage"] {
        let candidate = home.join(rel);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else { return false };
    if !meta.is_file() {
        return false;
    }
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

pub fn require_binary(call: &Call) -> Outcome<PathBuf> {
    find_binary().ok_or_else(|| {
        DriverFailure::engine(format!("{}: x86sim is not installed", call.label()))
            .with_hint("install x86sim (https://github.com/x86sim/x86sim) or set X86SIM_BIN")
    })
}

pub struct CliOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Runs `x86sim <args>` while polling its pipes directly so cancellation kills and reaps the child and background
/// grandchildren that inherit stdio cannot hang the read after the child exits.
pub fn run_cli<I, S>(program: &Path, args: I, call: &Call) -> Outcome<CliOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    call.check()?;
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| DriverFailure::engine(format!("{}: could not start {}: {error}", call.label(), program.display())))?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();

    let status = loop {
        drain_pipes(&mut stdout_pipe, &mut stderr_pipe, &mut stdout_bytes, &mut stderr_bytes, POLL_SLICE);
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                kill_and_reap(&mut child);
                return Err(DriverFailure::engine(format!("{}: could not wait for x86sim: {error}", call.label())));
            }
        }
        if let Err(failure) = call.check() {
            kill_and_reap(&mut child);
            return Err(failure);
        }
    };

    // Bounded post-exit drain so grandchildren that inherited stdout/stderr cannot block us forever.
    let drain_end = Instant::now() + DRAIN_AFTER_EXIT;
    while (stdout_pipe.is_some() || stderr_pipe.is_some()) && Instant::now() < drain_end {
        let left = drain_end.saturating_duration_since(Instant::now());
        if !drain_pipes(&mut stdout_pipe, &mut stderr_pipe, &mut stdout_bytes, &mut stderr_bytes, left) {
            break;
        }
    }

    Ok(CliOutput {
        code: status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
    })
}

/// Polls any open stdout/stderr pipe for up to `timeout` and reads ready chunks. Returns true if any pipe had activity.
fn drain_pipes(
    stdout_pipe: &mut Option<ChildStdout>,
    stderr_pipe: &mut Option<std::process::ChildStderr>,
    stdout_bytes: &mut Vec<u8>,
    stderr_bytes: &mut Vec<u8>,
    timeout: Duration,
) -> bool {
    let mut pfds = Vec::with_capacity(2);
    let mut map = Vec::with_capacity(2);
    if let Some(p) = stdout_pipe.as_ref() {
        pfds.push(libc::pollfd { fd: p.as_raw_fd(), events: libc::POLLIN, revents: 0 });
        map.push(0u8);
    }
    if let Some(p) = stderr_pipe.as_ref() {
        pfds.push(libc::pollfd { fd: p.as_raw_fd(), events: libc::POLLIN, revents: 0 });
        map.push(1u8);
    }
    if pfds.is_empty() {
        std::thread::sleep(timeout.min(POLL_SLICE));
        return false;
    }
    let wait_ms = timeout.as_millis().clamp(1, i32::MAX as u128) as libc::c_int;
    let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as libc::nfds_t, wait_ms) };
    if rc <= 0 {
        return false;
    }
    let mut active = false;
    let mut chunk = [0u8; 8192];
    for (pfd, which) in pfds.iter().zip(map.iter()) {
        if pfd.revents == 0 {
            continue;
        }
        active = true;
        if *which == 0 {
            if let Some(p) = stdout_pipe.as_mut() {
                match p.read(&mut chunk) {
                    Ok(0) | Err(_) => *stdout_pipe = None,
                    Ok(n) => stdout_bytes.extend_from_slice(&chunk[..n]),
                }
            }
        } else if let Some(p) = stderr_pipe.as_mut() {
            match p.read(&mut chunk) {
                Ok(0) | Err(_) => *stderr_pipe = None,
                Ok(n) => stderr_bytes.extend_from_slice(&chunk[..n]),
            }
        }
    }
    active
}

fn kill_and_reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Decoded MCP `tools/call` response.
pub struct ToolResult {
    pub structured: Option<Value>,
    pub text: String,
    pub is_error: bool,
}

impl ToolResult {
    pub fn into_structured(self, tool: &str, call: &Call) -> Outcome<Value> {
        if self.is_error {
            let reason = if self.text.trim().is_empty() { format!("x86sim {tool} failed") } else { self.text.trim().to_owned() };
            return Err(DriverFailure::engine(format!("{}: {reason}", call.label())));
        }
        if let Some(value) = self.structured {
            return Ok(value);
        }
        serde_json::from_str(&self.text).map_err(|error| DriverFailure::engine(format!("{}: x86sim {tool} returned unexpected output: {error}", call.label())))
    }

    pub fn into_text(self, tool: &str, call: &Call) -> Outcome<String> {
        if self.is_error {
            let reason = if self.text.trim().is_empty() { format!("x86sim {tool} failed") } else { self.text.trim().to_owned() };
            return Err(DriverFailure::engine(format!("{}: {reason}", call.label())));
        }
        Ok(self.text)
    }
}

struct LiveProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: NonBlockingLines,
    next_id: u64,
}

impl LiveProcess {
    fn spawn(program: &Path, call: &Call) -> Outcome<Self> {
        call.check()?;
        let mut child = Command::new(program)
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| DriverFailure::engine(format!("{}: could not start `{} mcp`: {error}", call.label(), program.display())))?;

        let stdin = child.stdin.take().expect("stdin piped");
        let stdout = NonBlockingLines::new(child.stdout.take().expect("stdout piped"));
        let mut proc = Self { child, stdin: Some(stdin), stdout, next_id: 1 };

        if let Err(failure) = proc.handshake(call) {
            kill_and_reap(&mut proc.child);
            return Err(failure);
        }
        Ok(proc)
    }

    fn handshake(&mut self, call: &Call) -> Outcome<()> {
        let (result, _) = self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "e2e-mobile-core", "version": "0.1" }
            }),
            call,
        );
        result?;
        self.notify("notifications/initialized", json!({}), call)
    }

    fn notify(&mut self, method: &str, params: Value, call: &Call) -> Outcome<()> {
        let line = serde_json::to_string(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .map_err(|error| DriverFailure::engine(format!("{}: could not encode mcp message: {error}", call.label())))?;
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(DriverFailure::engine(format!("{}: x86sim mcp stdin is closed", call.label())));
        };
        writeln!(stdin, "{line}")
            .and_then(|()| stdin.flush())
            .map_err(|error| DriverFailure::engine(format!("{}: could not write to x86sim mcp: {error}", call.label())))
    }

    /// Sends one JSON-RPC request and waits for its reply. The boolean reports whether bytes were written to stdin.
    fn request(&mut self, method: &str, params: Value, call: &Call) -> (Outcome<Value>, bool) {
        if let Err(failure) = call.check() {
            return (Err(failure), false);
        }
        let id = self.next_id;
        self.next_id += 1;
        let line = match serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })) {
            Ok(line) => line,
            Err(error) => return (Err(DriverFailure::engine(format!("{}: could not encode mcp request: {error}", call.label()))), false),
        };
        let Some(stdin) = self.stdin.as_mut() else {
            return (Err(DriverFailure::engine(format!("{}: x86sim mcp stdin is closed", call.label()))), false);
        };
        if let Err(error) = writeln!(stdin, "{line}").and_then(|()| stdin.flush()) {
            return (Err(DriverFailure::engine(format!("{}: could not send request to x86sim mcp: {error}", call.label()))), false);
        }

        loop {
            let raw = match self.stdout.read_line(call) {
                Ok(Some(line)) => line,
                Ok(None) => return (Err(DriverFailure::engine(format!("{}: x86sim mcp closed unexpectedly", call.label()))), true),
                Err(failure) => return (Err(failure), true),
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let message: Value = match serde_json::from_str(trimmed) {
                Ok(value) => value,
                Err(_) => continue,
            };
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                let text = error.get("message").and_then(Value::as_str).unwrap_or("mcp request failed");
                return (Err(DriverFailure::engine(format!("{}: x86sim mcp error: {text}", call.label()))), true);
            }
            return (Ok(message.get("result").cloned().unwrap_or(Value::Null)), true);
        }
    }

    fn shutdown_graceful(&mut self) {
        self.stdin.take();
        let deadline = Instant::now() + SHUTDOWN_WAIT;
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        kill_and_reap(&mut self.child);
    }

    fn abort_now(&mut self) {
        self.stdin.take();
        kill_and_reap(&mut self.child);
    }
}

/// A persistent `x86sim mcp` process over stdio JSON-RPC 2.0 that respawns cleanly after a timeout, cancel, or crash.
pub struct McpClient {
    program: PathBuf,
    live: Option<LiveProcess>,
}

impl McpClient {
    pub fn start(program: &Path, call: &Call) -> Outcome<Self> {
        let live = LiveProcess::spawn(program, call)?;
        Ok(Self { program: program.to_path_buf(), live: Some(live) })
    }

    pub fn call_tool(&mut self, name: &str, arguments: Value, call: &Call) -> Outcome<ToolResult> {
        self.call_tool_inner(name, arguments, false, call)
    }

    /// Calls a mutating MCP tool, marking errors `.delivered()` only after the request has been written to stdin.
    pub fn call_tool_mutating(&mut self, name: &str, arguments: Value, call: &Call) -> Outcome<ToolResult> {
        self.call_tool_inner(name, arguments, true, call)
    }

    fn call_tool_inner(&mut self, name: &str, arguments: Value, mutating: bool, call: &Call) -> Outcome<ToolResult> {
        call.check()?;
        if self.live.is_none() {
            self.live = Some(LiveProcess::spawn(&self.program, call)?);
        }
        let proc = self.live.as_mut().expect("live process ensured");
        let (outcome, sent) = proc.request("tools/call", json!({ "name": name, "arguments": arguments }), call);
        let result = match outcome {
            Ok(result) => result,
            Err(failure) => {
                // Any transport error, timeout, or cancel leaves the pipe in an unknown state: kill immediately and
                // drop `live` so the next call respawns cleanly without burning extra sleep time here.
                if matches!(failure.code, DriverErrorCode::Timeout | DriverErrorCode::Cancelled | DriverErrorCode::EngineFailure)
                    && let Some(mut dead) = self.live.take()
                {
                    dead.abort_now();
                }
                return Err(if mutating && sent { failure.delivered() } else { failure });
            }
        };

        let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let structured = result.get("structuredContent").cloned();
        let text = result
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|item| item.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        Ok(ToolResult { structured, text, is_error })
    }

    pub fn shutdown(&mut self) {
        if let Some(mut proc) = self.live.take() {
            proc.shutdown_graceful();
        }
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Line reader over a `ChildStdout` pipe that uses `poll(2)` so `Call` timeouts and cancellation wake it up promptly.
struct NonBlockingLines {
    pipe: ChildStdout,
    buf: Vec<u8>,
    ready: VecDeque<String>,
    eof: bool,
}

impl NonBlockingLines {
    fn new(pipe: ChildStdout) -> Self {
        Self { pipe, buf: Vec::with_capacity(4096), ready: VecDeque::new(), eof: false }
    }

    fn read_line(&mut self, call: &Call) -> Outcome<Option<String>> {
        loop {
            if let Some(line) = self.ready.pop_front() {
                return Ok(Some(line));
            }
            if self.eof {
                if self.buf.is_empty() {
                    return Ok(None);
                }
                let tail = String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned();
                return Ok(Some(tail));
            }
            call.check()?;
            let wait_ms = call.remaining().min(POLL_SLICE).as_millis().clamp(1, i32::MAX as u128) as libc::c_int;
            let mut pfd = libc::pollfd { fd: self.pipe.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            let rc = unsafe { libc::poll(&mut pfd, 1, wait_ms) };
            if rc < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(DriverFailure::engine(format!("{}: poll on x86sim mcp failed: {error}", call.label())));
            }
            if rc == 0 {
                continue;
            }
            if pfd.revents & (libc::POLLERR | libc::POLLNVAL) != 0 && pfd.revents & libc::POLLIN == 0 {
                self.eof = true;
                continue;
            }
            let mut chunk = [0u8; 8192];
            match self.pipe.read(&mut chunk) {
                Ok(0) => self.eof = true,
                Ok(n) => {
                    self.buf.extend_from_slice(&chunk[..n]);
                    self.drain_lines();
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(DriverFailure::engine(format!("{}: reading x86sim mcp failed: {error}", call.label()))),
            }
        }
    }

    fn drain_lines(&mut self) {
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            self.ready.push_back(String::from_utf8_lossy(&line).into_owned());
        }
    }
}
