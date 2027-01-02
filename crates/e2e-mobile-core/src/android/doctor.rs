//! What a machine, and one device, need before a session can open.

use super::adb::{Listed, Server, adb_binary, quiet, sdk_roots, sdk_tool};
use super::emulator::{self, Avd};
use crate::call::Call;
use crate::types::{DoctorCheck, DoctorStatus, DriverErrorCode, Outcome};
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

/// The oldest Android the server runs on: 9.
const OLDEST_SDK: u32 = 28;

const DEVICE: Duration = Duration::from_secs(10);

const ACCEL_TIMEOUT: Duration = Duration::from_secs(5);

const ACCEL_POLL: Duration = Duration::from_millis(25);

pub(super) fn check(name: &str, status: DoctorStatus, detail: impl Into<String>, hint: Option<&str>) -> DoctorCheck {
    DoctorCheck { name: name.into(), status, detail: detail.into(), hint: hint.map(str::to_owned), on_device: false }
}

fn find_tool(tool: &OsStr) -> Option<PathBuf> {
    let path = Path::new(tool);
    if path.is_absolute() || path.components().count() > 1 {
        return path.is_file().then(|| path.to_path_buf());
    }
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths).map(|dir| dir.join(tool)).find(|candidate| candidate.is_file())
}

/// The devices a session could open on. With none of them, and none to boot, no test can run.
fn pool(devices: &[Listed], can_boot: bool) -> DoctorCheck {
    use DoctorStatus::*;
    let ready = devices.iter().filter(|device| device.is_ready()).count();
    match (ready, devices.len()) {
        (0, 0) => check(
            "android devices",
            if can_boot { Warn } else { Fail },
            "none is connected",
            Some("boot an emulator, or connect a phone with USB debugging on"),
        ),
        (ready, all) if ready < all => {
            let unready: Vec<&Listed> = devices.iter().filter(|device| !device.is_ready()).collect();
            let refused: Vec<String> = unready.iter().map(|device| format!("{} is {}", device.serial, device.state)).collect();
            let hint = if unready.iter().all(|device| device.state == "no permissions") {
                "check USB permissions for the device (on Linux, configure udev rules and replug the cable)"
            } else {
                "unlock the phone and accept its debugging prompt, or reconnect it"
            };
            check("android devices", Warn, format!("{ready} of {all} are ready: {}", refused.join(", ")), Some(hint))
        }
        (ready, _) => check("android devices", Pass, format!("ready: {ready}"), None),
    }
}

/// Parses the `accel:\n<code>\n<message>\naccel` envelope that `emulator-check accel` prints.
fn parse_accel_envelope(stdout: &str) -> (Option<i32>, Option<&str>) {
    let mut lines = stdout.lines().map(str::trim).skip_while(|line| *line != "accel:");
    if lines.next().is_none() {
        return (None, None);
    }
    let body: Vec<&str> = lines.take_while(|line| *line != "accel").filter(|line| !line.is_empty()).collect();
    let code = body.first().and_then(|line| line.parse::<i32>().ok());
    let detail = body.iter().copied().find(|line| line.parse::<i32>().is_err());
    (code, detail)
}

fn accel_check(code: Option<i32>, stdout: &str, stderr: &str) -> DoctorCheck {
    use DoctorStatus::*;
    let (envelope_code, envelope_detail) = parse_accel_envelope(stdout);
    let status_code = envelope_code.or(code);
    if status_code == Some(0) && code == Some(0) {
        return check("android acceleration", Pass, envelope_detail.unwrap_or("hardware acceleration is usable"), None);
    }
    if envelope_code.is_none() && envelope_detail.is_none() {
        let err_line = stderr.lines().map(str::trim).find(|line| !line.is_empty());
        let detail = match err_line {
            Some(line) => format!("could not check hardware acceleration: {line}"),
            None => "could not check hardware acceleration".to_owned(),
        };
        return check("android acceleration", Warn, detail, Some("verify your Android emulator installation"));
    }
    let detail = envelope_detail.unwrap_or("hardware acceleration is not available");
    let lower = detail.to_ascii_lowercase();
    let hint = match status_code {
        Some(11) => "add this user to the kvm group or check /dev/kvm permissions",
        Some(3 | 4 | 6 | 8 | 9) => "enable CPU virtualization (KVM on Linux, Hypervisor on macOS, or WHPX/AEHD on Windows)",
        _ if lower.contains("permission") => "add this user to the kvm group or check /dev/kvm permissions",
        _ if lower.contains("not installed") || lower.contains("not supported") || lower.contains("vt disabled") || lower.contains("not found") => {
            "enable CPU virtualization (KVM on Linux, Hypervisor on macOS, or WHPX/AEHD on Windows)"
        }
        _ => "enable hardware acceleration to boot Android emulators",
    };
    check("android acceleration", Warn, detail, Some(hint))
}

fn check_acceleration(call: &Call) -> Outcome<Option<DoctorCheck>> {
    let checker = sdk_tool("emulator", "emulator-check");
    if find_tool(&checker).is_none() {
        return Ok(None);
    }
    let mut child = match quiet(&checker).arg("accel").stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => {
            return Ok(Some(check(
                "android acceleration",
                DoctorStatus::Warn,
                format!("could not run emulator-check: {error}"),
                Some("verify your Android emulator installation"),
            )));
        }
    };
    let read_pipe = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(reader) = pipe {
                let _ = reader.take(8192).read_to_end(&mut buf);
            }
            buf
        })
    };
    let out_reader = read_pipe(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err_reader = read_pipe(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let capped = call.capped(ACCEL_TIMEOUT);
    let waited = capped.until(ACCEL_TIMEOUT, ACCEL_POLL, || Ok(child.try_wait().ok().flatten()));
    match waited {
        Ok(Some(status)) => {
            let stdout = String::from_utf8_lossy(&out_reader.join().unwrap_or_default()).into_owned();
            let stderr = String::from_utf8_lossy(&err_reader.join().unwrap_or_default()).into_owned();
            Ok(Some(accel_check(status.code(), &stdout, &stderr)))
        }
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = out_reader.join();
            let _ = err_reader.join();
            Ok(Some(check("android acceleration", DoctorStatus::Warn, "emulator-check accel timed out", Some("verify hardware acceleration on this machine"))))
        }
        Err(failure) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = out_reader.join();
            let _ = err_reader.join();
            if failure.code == DriverErrorCode::Timeout && !call.remaining().is_zero() {
                call.check()?;
                Ok(Some(check(
                    "android acceleration",
                    DoctorStatus::Warn,
                    "emulator-check accel timed out",
                    Some("verify hardware acceleration on this machine"),
                )))
            } else {
                Err(failure)
            }
        }
    }
}

pub fn examine(server: &Server, serial: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let adb = adb_binary();
    let has_adb = find_tool(&adb).is_some();
    let avds = emulator::avds();
    let emulator = sdk_tool("emulator", "emulator");
    let resolved_emulator = find_tool(&emulator).map(|path| std::fs::canonicalize(&path).unwrap_or(path));
    let has_emulator = resolved_emulator.is_some();
    let accel = if has_emulator && server.is_local() { check_acceleration(call)? } else { None };
    let mut roots = sdk_roots();
    if let Some(root) = resolved_emulator.as_deref().and_then(sdk_root_of)
        && !roots.iter().any(|existing| existing == root)
    {
        roots.push(root.to_path_buf());
    }
    roots.retain(|root| root.is_dir());
    let host_arches = resolved_emulator.as_deref().map(host_qemu_arches).unwrap_or_default();
    examine_with(server, serial, call, has_adb.then_some(adb.as_os_str()), has_emulator, &avds, accel, &roots, &host_arches)
}

fn sdk_root_of(emulator_path: &Path) -> Option<&Path> {
    if !emulator_path.is_absolute() {
        return None;
    }
    let dir = emulator_path.parent()?;
    dir.file_name().and_then(|name| name.to_str()).filter(|name| name.eq_ignore_ascii_case("emulator")).and_then(|_| dir.parent())
}

fn host_qemu_arches(emulator_path: &Path) -> Vec<&'static str> {
    if !emulator_path.is_absolute() {
        return Vec::new();
    }
    let Some(qemu_dir) = emulator_path.parent().map(|dir| dir.join("qemu")) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(qemu_dir) else {
        return Vec::new();
    };
    let mut arches = Vec::new();
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if (name.ends_with("-x86_64") || name.ends_with("-x86")) && !arches.contains(&"x86_64") {
            arches.push("x86_64");
        } else if (name.ends_with("-aarch64") || name.ends_with("-arm64")) && !arches.contains(&"arm64") {
            arches.push("arm64");
        }
    }
    arches
}

fn avd_arch_family(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "x86_64" | "x86" => Some("x86_64"),
        "arm64-v8a" | "arm64" | "aarch64" => Some("arm64"),
        _ => None,
    }
}

fn join_sysdir(root: &Path, sysdir: &str) -> PathBuf {
    let mut joined = root.to_path_buf();
    for part in sysdir.split(['/', '\\']).filter(|part| !part.is_empty()) {
        joined.push(part);
    }
    joined
}

fn sysdir_exists(sysdir: &str, roots: &[PathBuf]) -> bool {
    let direct = Path::new(sysdir);
    if direct.is_absolute() {
        return direct.is_dir();
    }
    roots.iter().any(|root| join_sysdir(root, sysdir).is_dir())
}

fn avd_problem(avd: &Avd, sdk_roots: &[PathBuf], host_arches: &[&str]) -> Option<(String, &'static str)> {
    let Some(dir) = avd.directory.as_deref() else {
        return Some((format!("{} does not say where its directory is", avd.name), "recreate the virtual device in Android Studio or with avdmanager"));
    };
    if !dir.is_dir() {
        return Some((
            format!("{} points at missing directory {}", avd.name, dir.display()),
            "recreate the virtual device in Android Studio or with avdmanager",
        ));
    }
    let config_path = dir.join("config.ini");
    let raw = match std::fs::read(&config_path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Some((format!("{} is missing config.ini", avd.name), "recreate the virtual device in Android Studio or with avdmanager"));
        }
        Err(err) => {
            return Some((format!("{} could not read config.ini: {err}", avd.name), "check file permissions or recreate the virtual device in Android Studio"));
        }
    };
    let config = String::from_utf8_lossy(&raw);
    let prop = |key: &str| {
        config.lines().find_map(|line| line.split_once('=').filter(|(name, _)| name.trim() == key).map(|(_, value)| value.trim())).filter(|v| !v.is_empty())
    };
    let sysdirs: Vec<&str> = ["image.sysdir.1", "image.sysdir.2"].into_iter().filter_map(prop).collect();
    let checkable: Vec<&str> = sysdirs.into_iter().filter(|sysdir| Path::new(sysdir).is_absolute() || !sdk_roots.is_empty()).collect();
    if !checkable.is_empty() && !checkable.iter().any(|sysdir| sysdir_exists(sysdir, sdk_roots)) {
        return Some((
            format!("{} system image {} is not installed", avd.name, checkable[0]),
            "install the system image with sdkmanager or in Android Studio's SDK Manager, and check ANDROID_HOME",
        ));
    }
    if !host_arches.is_empty()
        && let Some(raw_arch) = prop("abi.type").or_else(|| prop("hw.cpu.arch"))
        && let Some(family) = avd_arch_family(raw_arch)
        && !host_arches.contains(&family)
    {
        return Some((
            format!("{} uses {raw_arch} which does not match this host's emulator architecture", avd.name),
            "create a virtual device with a system image matching this machine's CPU architecture",
        ));
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn examine_with(
    server: &Server,
    serial: Option<&str>,
    call: &Call,
    adb: Option<&OsStr>,
    has_emulator: bool,
    avds: &[Avd],
    accel: Option<DoctorCheck>,
    sdk_roots: &[PathBuf],
    host_arches: &[&str],
) -> Outcome<Vec<DoctorCheck>> {
    use DoctorStatus::*;
    let mut checks = Vec::new();
    checks.push(match adb {
        Some(path) => check("android sdk", Pass, format!("adb is {}", path.to_string_lossy()), None),
        None => check(
            "android sdk",
            Warn,
            "adb is not installed, so a missing ADB server cannot be started",
            Some("install Android's platform-tools and set ANDROID_HOME"),
        ),
    });
    let broken: Vec<(&Avd, (String, &'static str))> = if has_emulator && server.is_local() {
        avds.iter().filter_map(|avd| avd_problem(avd, sdk_roots, host_arches).map(|problem| (avd, problem))).collect()
    } else {
        Vec::new()
    };
    let bootable_avds = avds.len().saturating_sub(broken.len());
    checks.push(match (has_emulator, avds.len(), broken.len()) {
        (true, 0, _) => {
            check("android emulator", Warn, "no virtual device is set up", Some("create one in Android Studio's device manager, or connect a phone"))
        }
        (true, count, 0) => check("android emulator", Pass, format!("virtual devices: {count}"), None),
        (true, count, bad) => {
            let summary = broken.iter().map(|(_, (detail, _))| detail.as_str()).collect::<Vec<_>>().join("; ");
            let hint = broken.first().map(|(_, (_, hint))| *hint);
            check("android emulator", Warn, format!("{bootable_avds} of {count} virtual device(s) ready ({bad} broken: {summary})"), hint)
        }
        (false, _, _) => check("android emulator", Warn, "the emulator is not installed, so only connected devices can be used", None),
    });
    if let Some(accel) = accel {
        checks.push(accel);
    }
    match server.version(call) {
        Ok(version) => {
            let version = u32::from_str_radix(&version, 16).map_or(version, |version| version.to_string());
            checks.push(check("adb server", Pass, format!("version {version} answers at {}", server.address()), None));
        }
        Err(failure) => {
            call.check()?;
            checks.push(check("adb server", Fail, failure.message, failure.hint.as_deref()));
            return Ok(checks);
        }
    }
    let devices = super::android_devices(server, call)?;
    let Some(serial) = serial else {
        checks.push(pool(&devices, has_emulator && server.is_local() && bootable_avds > 0));
        return Ok(checks);
    };
    let found = match devices.iter().find(|device| device.serial == serial) {
        None if avds.iter().any(|avd| avd.name == serial) => {
            if !server.is_local() {
                check(
                    "android device",
                    Fail,
                    format!("{serial} is a local virtual device, but ADB points at a remote server"),
                    Some("start an emulator on the remote host, or point ADB at this machine"),
                )
            } else if !has_emulator {
                check(
                    "android device",
                    Fail,
                    format!("{serial} is a virtual device, but the Android emulator is not installed"),
                    Some("install the Android emulator and set ANDROID_HOME"),
                )
            } else if let Some((_, (detail, hint))) = broken.iter().find(|(avd, _)| avd.name == serial) {
                check("android device", Fail, detail.clone(), Some(hint))
            } else {
                check("android device", Pass, format!("{serial} is a virtual device that is not running"), None)
            }
        }
        None => check("android device", Fail, format!("{serial} is not connected"), Some("list the connected devices with `adb devices`")),
        Some(device) if !device.is_ready() => {
            let hint = if device.state == "no permissions" {
                "check USB permissions for the device (on Linux, configure udev rules and replug the cable)"
            } else {
                "unlock the device and accept its debugging prompt, or reconnect it"
            };
            check("android device", Fail, format!("{serial} is {}", device.state), Some(hint))
        }
        Some(_) => {
            let limited = call.capped(DEVICE);
            let read = server
                .device(serial, &limited)
                .and_then(|device| device.shell("echo \"=$(getprop ro.build.version.sdk)\"; echo \"=$(getprop sys.boot_completed)\"", &limited));
            match read.map(|output| output.text()) {
                Err(failure) => {
                    call.check()?;
                    check("android device", Fail, failure.message, failure.hint.as_deref())
                }
                Ok(answer) => {
                    let mut lines = answer.lines().map(|line| line.trim().trim_start_matches('='));
                    let sdk = lines.next().and_then(|sdk| sdk.parse::<u32>().ok());
                    let booted = lines.next();
                    match sdk {
                        None => check(
                            "android device",
                            Fail,
                            format!("{serial} did not report its Android API level"),
                            Some("wait for the device to finish starting, or reconnect it"),
                        ),
                        Some(sdk) if sdk < OLDEST_SDK => {
                            check("android device", Fail, format!("{serial} runs API {sdk}"), Some("use Android 9 (API 28) or later"))
                        }
                        Some(_) if booted != Some("1") => {
                            check("android device", Fail, format!("{serial} is still booting"), Some("wait for it to reach the home screen"))
                        }
                        Some(sdk) => check("android device", Pass, format!("{serial} is ready and runs API {sdk}"), None),
                    }
                }
            }
        }
    };
    checks.push(found.on_device());
    Ok(checks)
}

#[cfg(test)]
mod tests {
    use super::super::adb::tests::{FakeAdb, call, packet};
    use super::*;
    use std::io::Write;

    #[test]
    fn no_device_is_a_failure_unless_one_can_be_booted() {
        let phone = |state: &str| Listed { serial: "R58M123".into(), state: state.into(), model: None };
        assert_eq!([pool(&[], false).status, pool(&[], true).status], [DoctorStatus::Fail, DoctorStatus::Warn]);
        assert_eq!([pool(&[phone("device")], false).status, pool(&[phone("offline")], false).status], [DoctorStatus::Pass, DoctorStatus::Warn]);
    }

    #[test]
    fn acceleration_check_maps_real_exit_codes_and_errors_to_actionable_checks() {
        let ok = accel_check(Some(0), "accel:\n0\nKVM (version 12) is installed and usable.\naccel\n", "");
        assert_eq!(ok.status, DoctorStatus::Pass);
        assert!(ok.detail.contains("KVM (version 12)"));
        assert_eq!(ok.hint, None);

        let perm = accel_check(Some(11), "accel:\n11\nThis user doesn't have permissions to use KVM (/dev/kvm).\naccel\n", "");
        assert_eq!(perm.status, DoctorStatus::Warn);
        assert!(perm.hint.as_deref().unwrap_or("").contains("kvm group"));

        let missing = accel_check(Some(8), "accel:\n8\n/dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded\naccel\n", "");
        assert_eq!(missing.status, DoctorStatus::Warn);
        assert!(missing.hint.as_deref().unwrap_or("").contains("virtualization"), "exit 8 must hint virtualization, got {:?}", missing.hint);

        let broken = accel_check(Some(127), "", "libfoo.so: cannot open shared object file\n");
        assert_eq!(broken.status, DoctorStatus::Warn);
        assert!(broken.detail.contains("libfoo.so"));
    }

    #[test]
    fn examine_reports_device_readiness_stopped_avds_and_empty_sdk_without_host_probes() {
        let run = |listing: &'static str, props: &'static str, serial: &str, has_emulator: bool, avds: &[Avd]| -> DoctorCheck {
            let adb = FakeAdb::new(move |asked, stream| {
                if asked == "host:version" {
                    let _ = write!(stream, "00040029");
                } else if asked == "host:devices-l" {
                    let _ = write!(stream, "{:04x}{listing}", listing.len());
                } else if asked.contains("ro.build.version.sdk") {
                    let _ = stream.write_all(&[packet(1, props.as_bytes()), packet(3, &[0])].concat());
                }
            });
            examine_with(&adb.server, Some(serial), &call(5000), Some(OsStr::new("/usr/bin/adb")), has_emulator, avds, None, &[], &[])
                .unwrap()
                .into_iter()
                .find(|c| c.name == "android device")
                .unwrap()
        };

        let ready = run("emulator-5554 device model:Pixel_6\n", "=36\n=1\n", "emulator-5554", true, &[]);
        assert_eq!(ready.status, DoctorStatus::Pass);
        assert!(ready.detail.contains("API 36"));

        let old = run("emulator-5554 device model:Pixel_6\n", "=27\n=1\n", "emulator-5554", true, &[]);
        assert_eq!(old.status, DoctorStatus::Fail);
        assert!(old.detail.contains("API 27"));

        let booting = run("emulator-5554 device model:Pixel_6\n", "=36\n=0\n", "emulator-5554", true, &[]);
        assert_eq!(booting.status, DoctorStatus::Fail);
        assert!(booting.detail.contains("still booting"));

        // Empty SDK with boot_completed=1 must not shift "1" into API 1.
        let empty = run("emulator-5554 device model:Pixel_6\n", "=\n=1\n", "emulator-5554", true, &[]);
        assert_eq!(empty.status, DoctorStatus::Fail);
        assert!(empty.detail.contains("did not report"));
        assert!(!empty.detail.contains("API 1"));

        let unauthorized = run("R58M123 unauthorized\n", "", "R58M123", true, &[]);
        assert_eq!(unauthorized.status, DoctorStatus::Fail);
        assert!(unauthorized.detail.contains("unauthorized"));

        let missing = run("", "", "emulator-5599", true, &[]);
        assert_eq!(missing.status, DoctorStatus::Fail);
        assert!(missing.detail.contains("not connected"));

        let directory = std::env::temp_dir().join(format!("e2e-doctor-stopped-{}.avd", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("config.ini"), "abi.type=x86_64\n").unwrap();
        let avds = [Avd { name: "Pixel_9".into(), directory: Some(directory.clone()) }];
        let stopped_ok = run("", "", "Pixel_9", true, &avds);
        assert_eq!((stopped_ok.status, stopped_ok.hint.as_deref()), (DoctorStatus::Pass, None));

        let stopped_no_emu = run("", "", "Pixel_9", false, &avds);
        assert_eq!(stopped_no_emu.status, DoctorStatus::Fail);
        assert!(stopped_no_emu.detail.contains("emulator is not installed"));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn examine_diagnoses_missing_avd_dir_config_system_image_and_mismatched_arch() {
        let root = std::env::temp_dir().join(format!("e2e-doctor-avd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let sdk = root.join("sdk");
        let sys_ok = sdk.join("system-images/android-36/google_apis/x86_64");
        std::fs::create_dir_all(&sys_ok).unwrap();

        let make_avd = |name: &str, config: Option<&str>| {
            let dir = root.join(format!("{name}.avd"));
            std::fs::create_dir_all(&dir).unwrap();
            if let Some(cfg) = config {
                std::fs::write(dir.join("config.ini"), cfg).unwrap();
            }
            Avd { name: name.into(), directory: Some(dir) }
        };

        let healthy = make_avd("Good_AVD", Some("image.sysdir.1=system-images/android-36/google_apis/x86_64/\nabi.type=x86_64\n"));
        let backslash_ok = make_avd("Win_AVD", Some("image.sysdir.1=system-images\\android-36\\google_apis\\x86_64\\\nabi.type=x86_64\n"));
        let sysdir2_ok = make_avd(
            "Fallback_AVD",
            Some("image.sysdir.1=system-images/android-99/google_apis/x86_64/\nimage.sysdir.2=system-images/android-36/google_apis/x86_64/\nabi.type=x86_64\n"),
        );
        let unknown_dir = Avd { name: "Unknown_Dir".into(), directory: None };
        let missing_dir = Avd { name: "Missing_Dir".into(), directory: Some(root.join("gone.avd")) };
        let missing_cfg = make_avd("Missing_Cfg", None);
        let missing_img = make_avd("Missing_Img", Some("image.sysdir.1=system-images/android-99/google_apis/x86_64/\nabi.type=x86_64\n"));
        let wrong_arch = make_avd("Wrong_Arch", Some("image.sysdir.1=system-images/android-36/google_apis/x86_64/\nabi.type=arm64-v8a\n"));

        assert_eq!(sdk_root_of(Path::new("emulator")), None);
        assert!(host_qemu_arches(Path::new("emulator")).is_empty());
        assert_eq!(sdk_root_of(&sdk.join("emulator/emulator")), Some(sdk.as_path()));
        std::fs::create_dir_all(sdk.join("emulator/qemu/linux-x86_64")).unwrap();
        assert_eq!(host_qemu_arches(&sdk.join("emulator/emulator")), vec!["x86_64"]);
        assert_eq!(avd_arch_family("armeabi-v7a"), None);

        let run_with = |listing: &'static str, serial: Option<&str>, avds: &[Avd]| {
            let adb = FakeAdb::new(move |asked, stream| {
                if asked == "host:version" {
                    let _ = write!(stream, "00040029");
                } else if asked == "host:devices-l" {
                    let _ = write!(stream, "{:04x}{listing}", listing.len());
                }
            });
            examine_with(&adb.server, serial, &call(5000), Some(OsStr::new("/usr/bin/adb")), true, avds, None, std::slice::from_ref(&sdk), &["x86_64"]).unwrap()
        };

        let check_named = |avd: &Avd, expected_status: DoctorStatus, needle: &str| {
            let checks = run_with("", Some(&avd.name), std::slice::from_ref(avd));
            let dev = checks.iter().find(|c| c.name == "android device").unwrap();
            assert_eq!(dev.status, expected_status, "{dev:?}");
            assert!(dev.detail.contains(needle), "{dev:?}");
        };
        check_named(&healthy, DoctorStatus::Pass, "not running");
        check_named(&backslash_ok, DoctorStatus::Pass, "not running");
        check_named(&sysdir2_ok, DoctorStatus::Pass, "not running");
        check_named(&unknown_dir, DoctorStatus::Fail, "where its directory is");
        check_named(&missing_dir, DoctorStatus::Fail, "missing directory");
        check_named(&missing_cfg, DoctorStatus::Fail, "missing config.ini");
        check_named(&missing_img, DoctorStatus::Fail, "not installed");
        check_named(&wrong_arch, DoctorStatus::Fail, "arm64-v8a");

        let all_bad = run_with("", None, std::slice::from_ref(&missing_img));
        assert_eq!(all_bad.iter().find(|c| c.name == "android emulator").unwrap().status, DoctorStatus::Warn);
        assert_eq!(all_bad.iter().find(|c| c.name == "android devices").unwrap().status, DoctorStatus::Fail);

        let no_directory = run_with("", None, std::slice::from_ref(&unknown_dir));
        assert_eq!(no_directory.iter().find(|c| c.name == "android emulator").unwrap().status, DoctorStatus::Warn);
        assert_eq!(no_directory.iter().find(|c| c.name == "android devices").unwrap().status, DoctorStatus::Fail);

        let with_phone = run_with("R58M123 device model:Pixel_9\n", None, std::slice::from_ref(&missing_img));
        assert_eq!(with_phone.iter().find(|c| c.name == "android emulator").unwrap().status, DoctorStatus::Warn);
        assert_eq!(with_phone.iter().find(|c| c.name == "android devices").unwrap().status, DoctorStatus::Pass);

        let mixed = run_with("", None, &[healthy, missing_img]);
        assert_eq!(mixed.iter().find(|c| c.name == "android emulator").unwrap().status, DoctorStatus::Warn);
        assert_eq!(mixed.iter().find(|c| c.name == "android devices").unwrap().status, DoctorStatus::Warn);

        let _ = std::fs::remove_dir_all(&root);
    }
}
