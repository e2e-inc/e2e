//! The Android virtual devices of this machine: which there are, and how one is booted.

use super::adb::{Device, Server, quiet, sdk_tool};
use super::console::{Console, port_of};
use super::describe;
use crate::call::Call;
use crate::driver::{LockedFile, claims};
use crate::types::*;
use std::fs::{File, TryLockError};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, ExitStatus};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// The console ports an ADB server looks for emulators on. Each takes the next one too, for its adbd.
const PORTS: std::ops::RangeInclusive<u16> = 5554..=5584;

const POLL: Duration = Duration::from_millis(250);

/// How long to wait for word from the ADB server before looking whether the emulator itself still runs.
const LOOK: Duration = Duration::from_secs(1);

/// How long the lock screen of an emulator that just booted may take to leave.
const LOCK_LEAVES: Duration = Duration::from_secs(10);

/// How long an unauthorized or no-permissions phone is given for the user to accept the prompt before failing fast.
const UNTRUSTED_GRACE: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Avd {
    pub name: String,
    pub directory: Option<PathBuf>,
}

impl Avd {
    pub fn info(&self) -> DeviceInfo {
        let config = self.directory.as_ref().and_then(|directory| std::fs::read_to_string(directory.join("config.ini")).ok()).unwrap_or_default();
        let value =
            |key: &str| config.lines().find_map(|line| line.split_once('=').filter(|(name, _)| name.trim() == key).map(|(_, value)| value.trim().to_owned()));
        let tv = value("tag.id").is_some_and(|tag| tag.contains("tv"));
        let os_version = value("target")
            .and_then(|target| android_version(&target))
            .or_else(|| value("image.sysdir.1").and_then(|dir| android_version_from_sysdir(&dir)))
            .or_else(|| {
                let name = format!("{}.ini", self.name);
                let ini = self
                    .directory
                    .as_ref()
                    .and_then(|dir| dir.parent())
                    .map(|parent| parent.join(&name))
                    .filter(|path| path.is_file())
                    .or_else(|| avd_home().map(|home| home.join(&name)).filter(|path| path.is_file()))?;
                let text = std::fs::read_to_string(ini).ok()?;
                text.lines()
                    .find_map(|line| line.split_once('=').filter(|(key, _)| key.trim() == "target").map(|(_, val)| val.trim()))
                    .and_then(android_version)
            });
        DeviceInfo {
            id: self.name.clone(),
            name: value("avd.ini.displayname").unwrap_or_else(|| self.name.replace('_', " ")),
            platform: Platform::Android,
            kind: if tv { DeviceKind::Tv } else { DeviceKind::Emulator },
            backend: DeviceBackend::Android,
            os_version,
            booted: false,
        }
    }
}

/// Turns an AVD target component (such as `android-36` or `android-36-ext14`) into
/// the Android release version string that `ro.build.version.release` reports on a booted device (API 28+).
fn android_version(value: &str) -> Option<String> {
    let rest = value.trim().strip_prefix("android-")?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let api: u32 = digits.parse().ok()?;
    let version = match api {
        28..=31 => (api - 19).to_string(),
        32 => "12".into(),
        33.. => (api - 20).to_string(),
        _ => return None,
    };
    Some(version)
}

/// Extracts the API component from an `image.sysdir.*` path (the component after `system-images`).
fn android_version_from_sysdir(path: &str) -> Option<String> {
    let mut parts = path.split(['/', '\\']).filter(|part| !part.is_empty());
    while let Some(part) = parts.next() {
        if part.eq_ignore_ascii_case("system-images") {
            return parts.next().and_then(android_version);
        }
    }
    None
}

fn avd_home() -> Option<PathBuf> {
    let variable = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    variable("ANDROID_AVD_HOME")
        .or_else(|| variable("ANDROID_USER_HOME").map(|home| home.join("avd")))
        .or_else(|| variable("ANDROID_EMULATOR_HOME").map(|home| home.join("avd")))
        .or_else(|| std::env::home_dir().map(|home| home.join(".android").join("avd")))
}

/// The AVDs, by the files `emulator -list-avds` reads, without the second that starting it takes.
pub fn avds() -> Vec<Avd> {
    avd_home().map(|home| avds_in(&home)).unwrap_or_default()
}

fn avds_in(home: &Path) -> Vec<Avd> {
    let Ok(entries) = std::fs::read_dir(home) else { return Vec::new() };
    let mut avds: Vec<Avd> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "ini"))
        .filter_map(|path| {
            let name = path.file_stem()?.to_str()?.to_owned();
            let ini = std::fs::read_to_string(&path).ok()?;
            let entry = |key: &str| {
                ini.lines().find_map(|line| {
                    line.split_once('=').filter(|(name, _)| name.trim() == key).map(|(_, value)| value.trim()).filter(|value| !value.is_empty())
                })
            };
            let absolute = entry("path").map(PathBuf::from);
            let relative = entry("path.rel").and_then(|rel| resolve_relative_avd(home, rel));
            let directory = match (absolute, relative) {
                (Some(path), _) if path.is_dir() => Some(path),
                (_, Some(path)) if path.is_dir() => Some(path),
                (absolute, relative) => absolute.or(relative),
            };
            Some(Avd { name, directory })
        })
        .collect();
    avds.sort_by(|a, b| a.name.cmp(&b.name));
    avds
}

fn resolve_relative_avd(home: &Path, rel: &str) -> Option<PathBuf> {
    let candidates = [
        home.parent().filter(|parent| !parent.as_os_str().is_empty()).map(|parent| parent.join(rel)),
        Some(home.join(rel)),
        rel.strip_prefix("avd/").or_else(|| rel.strip_prefix("avd\\")).filter(|tail| !tail.is_empty()).map(|tail| home.join(tail)),
    ];
    candidates.iter().flatten().find(|path| path.is_dir()).cloned().or_else(|| candidates.into_iter().flatten().next())
}

/// Boots an AVD on a free port, and returns once a session can open on it. The emulator outlives this process; it is ended
/// again only when the boot fails.
pub fn boot(server: &Server, avd: &str, call: &Call) -> Outcome<DeviceInfo> {
    let taken: Vec<u16> = server.devices(call)?.iter().filter_map(|device| port_of(&device.serial)).collect();
    let (port, _hold) = reserve_port(&claims(), &taken)?.ok_or_else(|| {
        DriverFailure::engine(format!("{}: every emulator port of this machine is taken", call.label())).with_hint("shut an emulator down first")
    })?;
    boot_on(server, avd, port, &[], call)
}

/// A free port that no other boot on this machine gets while its lock is held. An emulator takes its port only a while
/// after it started.
fn reserve_port(claims: &Path, taken: &[u16]) -> Outcome<Option<(u16, LockedFile)>> {
    let is_free = |port: u16| TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok();
    std::fs::create_dir_all(claims).map_err(|error| DriverFailure::engine(format!("could not create {}: {error}", claims.display())))?;
    for port in PORTS.step_by(2).filter(|port| !taken.contains(port)) {
        // No claim of a device has a `~` in its name.
        let path = claims.join(format!("~emulator-port-{port}.lock"));
        let failed = |error: std::io::Error| DriverFailure::engine(format!("could not claim the emulator port {port}: {}: {error}", path.display()));
        let file = File::options().create(true).truncate(false).write(true).open(&path).map_err(failed)?;
        match file.try_lock() {
            // Looked at under the lock: a boot that ended since holds the port by now.
            Ok(()) if is_free(port) && is_free(port + 1) => return Ok(Some((port, LockedFile(file)))),
            Ok(()) => {
                let _ = file.unlock();
            }
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(error)) => return Err(failed(error)),
        }
    }
    Ok(None)
}

fn boot_on(server: &Server, avd: &str, port: u16, options: &[&str], call: &Call) -> Outcome<DeviceInfo> {
    let emulator = sdk_tool("emulator", "emulator");
    let log = std::env::temp_dir().join(format!("e2e-emulator-{port}-{}.log", std::process::id()));
    let output = File::create(&log).and_then(|file| Ok((file.try_clone()?, file)));
    let (output, errors) = output.map_err(|error| {
        let _ = std::fs::remove_file(&log);
        DriverFailure::engine(format!("{}: could not write {}: {error}", call.label(), log.display()))
    })?;
    let mut command = quiet(&emulator);
    command.args(["-avd", avd, "-port", &port.to_string(), "-no-snapshot", "-no-boot-anim"]).args(options).stdout(output).stderr(errors);
    if is_headless() {
        command.args(["-no-window", "-no-audio"]);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A Ctrl-C in the terminal ends this process, not the device.
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| {
        let _ = std::fs::remove_file(&log);
        DriverFailure::engine(format!("{}: could not run {}: {error}", call.label(), emulator.to_string_lossy()))
            .with_hint("install the Android emulator, and set ANDROID_HOME to the SDK that has it")
    })?;
    let serial = format!("emulator-{port}");
    let booted = wait_until_booted(server, &serial, Some((&mut child, &log)), call);
    let came_up = booted.is_ok();
    let booted = booted.and_then(|info| {
        // The boot worked, and an app that is opened on a lock screen fails with a reason of its own.
        let unlocking = call.capped(LOCK_LEAVES);
        let _ = server.device(&serial, &unlocking).and_then(|device| leave_lock_screen(&device, &unlocking));
        call.check()?;
        Ok(info)
    });
    match &booted {
        Ok(_) => {
            drop(reap(child));
            let _ = std::fs::remove_file(&log);
        }
        Err(failure) => {
            end(&mut child, avd, port, came_up, call);
            let keeps_log = failure.code != DriverErrorCode::Cancelled && failure.hint.as_deref().is_some_and(|hint| hint.contains(&log.display().to_string()));
            if !keeps_log {
                let _ = std::fs::remove_file(&log);
            }
        }
    }
    booted
}

/// Android starts on its lock screen, which no app opens over. A new virtual device has one that only takes a swipe, and one
/// with a credential is left to its owner.
fn leave_lock_screen(device: &Device, call: &Call) -> Outcome<bool> {
    let left = call.until(LOCK_LEAVES, POLL, || {
        let policy = device.shell("dumpsys window policy", call)?.text();
        let indent = |line: &str| line.len() - line.trim_start().len();
        let mut lines = policy.lines().skip_while(|line| line.trim() != "KeyguardServiceDelegate");
        let header = lines.next().map_or(0, indent);
        let keyguard: Vec<&str> = lines.take_while(|line| indent(line) > header).map(str::trim).collect();
        let says = |flag: &str| keyguard.iter().any(|line| line.strip_prefix(flag) == Some("=true"));
        if !says("showing") {
            return Ok(Some(true));
        }
        if says("secure") {
            return Ok(Some(false));
        }
        // Android drops one that comes while the display still turns on, so each look that finds the lock sends another.
        device.cmd(&["window", "dismiss-keyguard"], call)?;
        Ok(None)
    })?;
    Ok(left.unwrap_or(false))
}

/// The AVD that the emulator of a serial runs, by its console, which answers long before Android does.
pub fn avd_of(serial: &str, call: &Call) -> Option<String> {
    Console::open(port_of(serial)?, call).and_then(|mut console| console.avd(call)).ok()
}

/// The AVDs that the emulator of a serial may run: any of them when its console does not tell, and none for a phone.
pub fn sources_of(serial: &str, avds: &[Avd], call: &Call) -> Vec<String> {
    if port_of(serial).is_none() {
        return Vec::new();
    }
    avd_of(serial, call).map_or_else(|| avds.iter().map(|avd| avd.name.clone()).collect(), |avd| vec![avd])
}

/// A machine nobody watches has no screen to show a window on.
fn is_headless() -> bool {
    let var = |name: &str| std::env::var(name).ok();
    headless(var("CI").as_deref(), cfg!(target_os = "linux"), var("DISPLAY").as_deref(), var("WAYLAND_DISPLAY").as_deref())
}

fn headless(ci: Option<&str>, linux: bool, display: Option<&str>, wayland: Option<&str>) -> bool {
    let is_ci = ci.map(str::trim).is_some_and(|value| !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false"));
    let has_display = |value: Option<&str>| value.map(str::trim).is_some_and(|value| !value.is_empty());
    is_ci || (linux && !has_display(display) && !has_display(wayland))
}

fn boot_log_summary(output: &str) -> String {
    let mut matches: Vec<&str> = Vec::new();
    for line in output.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if ["ERROR", "FATAL", "PANIC"].iter().any(|level| line.contains(level)) && matches.last().copied() != Some(line) {
            matches.push(line);
        }
    }
    if !matches.is_empty() {
        let start = matches.len().saturating_sub(5);
        return matches[start..].join("; ");
    }
    let tail: Vec<&str> = output.lines().map(str::trim).filter(|line| !line.is_empty()).rev().take(3).collect();
    tail.into_iter().rev().collect::<Vec<_>>().join("; ")
}

fn boot_hint(output: &str, log: Option<&Path>, fallback: Option<&str>) -> Option<String> {
    let lower = output.to_ascii_lowercase();
    let advice = if [
        "/dev/kvm permission denied",
        "permission denied to access /dev/kvm",
        "cannot access /dev/kvm",
        "failed to open /dev/kvm",
        "kvm is required",
        "cpu acceleration is not supported",
        "requires hardware acceleration",
        "acceleration is not installed",
        "vt-x is disabled",
        "hardware acceleration is not available",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        Some("enable hardware acceleration (on Linux, check /dev/kvm access)")
    } else if ["no space left on device", "not enough disk space", "does not have enough disk space", "insufficient disk space"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        Some("free disk space before booting the emulator")
    } else if ["cannot find avd system path", "broken avd system path"].iter().any(|needle| lower.contains(needle)) {
        Some("install the AVD's system image with sdkmanager or in Android Studio's SDK Manager, and check ANDROID_HOME")
    } else if lower.contains("is not supported by the qemu2 emulator") {
        Some("create a virtual device with a system image matching this machine's CPU architecture")
    } else if lower.contains("running multiple emulators with the same avd") {
        Some("close the already-running emulator for this AVD, or boot a different AVD")
    } else {
        fallback
    };
    match (advice, log) {
        (Some(advice), Some(path)) => Some(format!("{advice}; emulator log kept at {}", path.display())),
        (Some(advice), None) => Some(advice.to_owned()),
        (None, Some(path)) => Some(format!("emulator log kept at {}", path.display())),
        (None, None) => None,
    }
}

fn boot_failure(code: DriverErrorCode, label: &str, summary: &str, output: &str, log: Option<&Path>, fallback_hint: Option<&str>) -> DriverFailure {
    let details = boot_log_summary(output);
    let message = if details.is_empty() { format!("{label}: {summary}") } else { format!("{label}: {summary}: {details}") };
    let failure = DriverFailure::new(code, message);
    match boot_hint(output, log, fallback_hint) {
        Some(hint) => failure.with_hint(hint),
        None => failure,
    }
}

/// Waits for an emulator to end, on a thread of its own. Without that it stays a zombie for as long as this process runs.
fn reap(mut child: Child) -> std::io::Result<JoinHandle<()>> {
    std::thread::Builder::new().name("e2e-emulator".into()).spawn(move || drop(child.wait()))
}

/// How a started emulator ended, once it did. On Windows the child only launches it, and may be done while it runs.
fn ended(child: &mut Child) -> Option<ExitStatus> {
    child.try_wait().ok().flatten().filter(|status| !(cfg!(windows) && status.success()))
}

fn end(child: &mut Child, avd: &str, port: u16, came_up: bool, call: &Call) {
    // On Windows ending the child leaves the emulator, which its console ends. Once the child is gone, only a boot that
    // came up tells that the emulator on the port is the one it started.
    if cfg!(windows) && (came_up || matches!(child.try_wait(), Ok(None))) {
        let ending = call.cleanup(Duration::from_secs(2));
        let _ = Console::open(port, &ending).and_then(|mut console| if console.avd(&ending)? == avd { console.kill(&ending) } else { Ok(()) });
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn untrusted_failure(serial: &str, state: &str, call: &Call) -> DriverFailure {
    let (label, hint) = if state == "unauthorized" {
        ("unauthorized", "unlock the device and accept its USB debugging prompt, then run again")
    } else {
        ("no permissions", "check USB permissions for the device (on Linux, configure udev rules and replug the cable)")
    };
    DriverFailure::engine(format!("{}: {serial} is {label}", call.label())).with_hint(hint)
}

/// Waits until Android on the device has started, which is well after ADB first lists it.
pub fn wait_until_booted(server: &Server, serial: &str, started: Option<(&mut Child, &Path)>, call: &Call) -> Outcome<DeviceInfo> {
    wait_until_booted_with(server, serial, started, call, Instant::now)
}

fn wait_until_booted_with(
    server: &Server,
    serial: &str,
    mut started: Option<(&mut Child, &Path)>,
    call: &Call,
    now: impl Fn() -> Instant,
) -> Outcome<DeviceInfo> {
    let mut refused_since: Option<Instant> = None;
    let check_untrusted = started.is_none() && port_of(serial).is_none();
    loop {
        let looking = call.capped(LOOK);
        let mut untrusted_state: Option<String> = None;
        let listed = server.track_devices(&looking, |devices| {
            let found = devices.iter().find(|device| device.serial == serial);
            untrusted_state =
                found.filter(|device| check_untrusted && matches!(device.state.as_str(), "unauthorized" | "no permissions")).map(|device| device.state.clone());
            // One look may bring several updates, and the grace starts over after any that does not refuse.
            refused_since = untrusted_state.as_ref().map(|_| refused_since.unwrap_or_else(&now));
            Ok(found.filter(|device| device.is_ready()).cloned())
        });
        let (listed, last_error) = match listed {
            Ok(listed) => (Some(listed), None),
            Err(failure) if failure.code == DriverErrorCode::Timeout => (None, None),
            // A transient ADB server disconnect mid-boot should not abort a boot that is still in progress.
            Err(failure) if failure.code == DriverErrorCode::EngineFailure && failure.retryable => (None, Some(failure)),
            Err(failure) => return Err(failure),
        };
        if let Some(listed) = &listed {
            // A device that just appeared drops its first connections.
            let limited = call.capped(Duration::from_secs(5));
            let ready = server.device(serial, &limited).and_then(|device| {
                let booted = device.shell("getprop sys.boot_completed", &limited)?.text() == "1";
                Ok(booted && device.ask(&["package", "path", "android"], &limited)?.starts_with("package:"))
            });
            if ready.unwrap_or(false) {
                return Ok(describe(server, listed, call));
            }
        } else if let (Some(state), Some(since)) = (untrusted_state, refused_since) {
            if now().duration_since(since) >= UNTRUSTED_GRACE {
                return Err(untrusted_failure(serial, &state, call));
            }
        } else {
            refused_since = None;
        }
        if let Some((child, log)) = started.as_mut()
            && let Some(status) = ended(child)
        {
            let output = std::fs::read(*log).unwrap_or_default();
            let output = String::from_utf8_lossy(&output);
            return Err(boot_failure(DriverErrorCode::EngineFailure, call.label(), &format!("the emulator ended with {status}"), &output, Some(*log), None));
        }
        let waited = call.check().and_then(|()| if listed.is_some() || last_error.is_some() { call.wait(POLL) } else { Ok(()) });
        if let Err(failure) = waited {
            if let Some((_, log)) = started.as_ref()
                && failure.code == DriverErrorCode::Timeout
            {
                let output = std::fs::read(*log).unwrap_or_default();
                let output = String::from_utf8_lossy(&output);
                let prefix = format!("{}: ", call.label());
                let reason = match &last_error {
                    Some(error) => {
                        let detail = error.message.strip_prefix(&prefix).unwrap_or(&error.message);
                        format!("timed out waiting for the emulator to boot (last ADB error: {detail})")
                    }
                    None => "timed out waiting for the emulator to boot".to_owned(),
                };
                let fallback_hint = last_error.as_ref().and_then(|error| error.hint.as_deref());
                return Err(boot_failure(DriverErrorCode::Timeout, call.label(), &reason, &output, Some(*log), fallback_hint));
            }
            return Err(failure);
        }
    }
}

#[cfg(test)]
mod tests;
