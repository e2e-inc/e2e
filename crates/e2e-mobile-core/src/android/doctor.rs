//! What a machine, and one device, need before a session can open.

use super::adb::{Listed, Server, adb_binary, quiet, sdk_tool};
use super::emulator::{self, Avd};
use crate::call::Call;
use crate::types::{DoctorCheck, DoctorStatus, DriverErrorCode, Outcome};
use std::ffi::OsStr;
use std::io::Read;
use std::path::Path;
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

fn is_found(tool: &OsStr) -> bool {
    let path = Path::new(tool);
    if path.is_absolute() || path.components().count() > 1 {
        return path.is_file();
    }
    std::env::var_os("PATH").is_some_and(|paths| std::env::split_paths(&paths).any(|directory| directory.join(tool).is_file()))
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
    if !is_found(&checker) {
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
    let has_adb = is_found(&adb);
    let avds = emulator::avds();
    let emulator = sdk_tool("emulator", "emulator");
    let has_emulator = is_found(&emulator);
    let accel = if has_emulator && server.is_local() { check_acceleration(call)? } else { None };
    examine_with(server, serial, call, has_adb.then_some(adb.as_os_str()), has_emulator, &avds, accel)
}

fn examine_with(
    server: &Server,
    serial: Option<&str>,
    call: &Call,
    adb: Option<&OsStr>,
    has_emulator: bool,
    avds: &[Avd],
    accel: Option<DoctorCheck>,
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
    checks.push(match (has_emulator, avds.len()) {
        (true, 0) => check("android emulator", Warn, "no virtual device is set up", Some("create one in Android Studio's device manager, or connect a phone")),
        (true, count) => check("android emulator", Pass, format!("virtual devices: {count}"), None),
        (false, _) => check("android emulator", Warn, "the emulator is not installed, so only connected devices can be used", None),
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
        checks.push(pool(&devices, has_emulator && server.is_local() && !avds.is_empty()));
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
            examine_with(&adb.server, Some(serial), &call(5000), Some(OsStr::new("/usr/bin/adb")), has_emulator, avds, None)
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

        let avds = [Avd { name: "Pixel_9".into(), directory: None }];
        let stopped_ok = run("", "", "Pixel_9", true, &avds);
        assert_eq!((stopped_ok.status, stopped_ok.hint.as_deref()), (DoctorStatus::Pass, None));

        let stopped_no_emu = run("", "", "Pixel_9", false, &avds);
        assert_eq!(stopped_no_emu.status, DoctorStatus::Fail);
        assert!(stopped_no_emu.detail.contains("emulator is not installed"));
    }
}
