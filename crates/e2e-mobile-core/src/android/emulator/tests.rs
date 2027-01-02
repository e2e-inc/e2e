use super::super::adb::tests::{FakeAdb, call, packet};
use super::*;
use std::cell::Cell;
use std::io::Write;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn virtual_devices_are_the_ini_files_of_the_avd_directory() {
    let root = std::env::temp_dir().join(format!("e2e-avds-{}", std::process::id()));
    let home = root.join("avd");
    let config = |name: &str, text: &str, ini: &str| {
        let directory = home.join(format!("{name}.avd"));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("config.ini"), text).unwrap();
        std::fs::write(home.join(format!("{name}.ini")), ini).unwrap();
    };
    let pixel_dir = home.join("Pixel_9.avd");
    config(
        "Pixel_9",
        "avd.ini.displayname=Pixel 9 Pro\ntag.id = google_apis\n",
        &format!("avd.ini.encoding=UTF-8\npath={}\ntarget=android-36\n", pixel_dir.display()),
    );
    config(
        "Living_Room",
        "tag.id=android-tv\nimage.sysdir.1=/opt/android-sdk/system-images/android-34/google_apis/x86_64/\n",
        "avd.ini.encoding=UTF-8\npath=/moved/away/Living_Room.avd\npath.rel=avd/Living_Room.avd\n",
    );
    let read: Vec<_> = avds_in(&home).iter().map(Avd::info).map(|info| (info.id, info.name, info.kind, info.os_version, info.booted)).collect();
    std::fs::remove_dir_all(&root).unwrap();
    assert_eq!(
        read,
        [
            ("Living_Room".into(), "Living Room".into(), DeviceKind::Tv, Some("14".into()), false),
            ("Pixel_9".into(), "Pixel 9 Pro".into(), DeviceKind::Emulator, Some("16".into()), false),
        ]
    );
    assert!(avds_in(&home).is_empty(), "a machine without a directory has none");
    assert_eq!(android_version("android-32").as_deref(), Some("12"));
    assert_eq!(android_version("android-26"), None);
    assert_eq!(android_version("android-Baklava"), None);
    assert_eq!(android_version_from_sysdir("/opt/android-33/sdk/system-images/android-36/google_apis/x86_64/").as_deref(), Some("16"));
    assert_eq!(android_version_from_sysdir("/opt/android-33/custom/google_apis/"), None);
}

#[test]
fn avd_relative_paths_work_under_custom_avd_homes_and_ignore_blank_entries() {
    let custom = std::env::temp_dir().join(format!("e2e-custom-avds-{}", std::process::id()));
    let dir = custom.join("Pixel_8.avd");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("config.ini"), "avd.ini.displayname=Pixel 8\n").unwrap();
    std::fs::write(custom.join("Pixel_8.ini"), "path=\npath.rel=avd/Pixel_8.avd\ntarget=android-35\n").unwrap();
    std::fs::write(custom.join("Empty.ini"), "path=\npath.rel=\n").unwrap();
    let infos: Vec<_> = avds_in(&custom).iter().map(Avd::info).map(|i| (i.id, i.name, i.os_version)).collect();
    std::fs::remove_dir_all(&custom).unwrap();
    assert_eq!(infos, [("Empty".into(), "Empty".into(), None), ("Pixel_8".into(), "Pixel 8".into(), Some("15".into()))]);
}

#[test]
fn headless_mode_ignores_false_ci_values_and_honors_linux_displays() {
    assert!(!headless(Some(" false "), false, None, None));
    assert!(!headless(Some("FALSE"), false, None, None));
    assert!(!headless(Some(" 0 "), false, None, None));
    assert!(!headless(Some("   "), false, None, None));
    assert!(headless(Some("true"), false, None, None));
    assert!(headless(Some("1"), false, None, None));
    assert!(headless(Some("false"), true, None, None));
    assert!(headless(Some("false"), true, Some("  "), None));
    assert!(!headless(Some("false"), true, Some(":0"), None));
    assert!(!headless(None, true, None, Some("wayland-0")));
}

#[test]
fn boot_failures_surface_tail_lines_and_actionable_hints() {
    let log = Path::new("/tmp/emu.log");
    let kvm = boot_failure(
        DriverErrorCode::EngineFailure,
        "boot",
        "the emulator ended with exit status: 1",
        "INFO | starting\nERROR | /dev/kvm permission denied\n",
        Some(log),
        None,
    );
    assert!(kvm.message.contains("/dev/kvm permission denied"));
    assert!(kvm.hint.as_deref().unwrap_or("").contains("/dev/kvm"));
    assert!(kvm.hint.as_deref().unwrap_or("").contains("/tmp/emu.log"));

    let healthy = "INFO | CPU Acceleration: working\nOk: Disk space requirements to run avd: e2e are met\nINFO | key ZkkVMHC==\n";
    let timeout = boot_failure(DriverErrorCode::Timeout, "boot", "timed out waiting for the emulator to boot", healthy, Some(log), None);
    assert_eq!(timeout.hint.as_deref(), Some("emulator log kept at /tmp/emu.log"));

    let empty = boot_failure(DriverErrorCode::EngineFailure, "boot", "the emulator ended with exit status: 1", "   \n", None, None);
    assert_eq!(empty.message, "boot: the emulator ended with exit status: 1");
    assert_eq!(empty.hint, None);

    for (output, expected) in [
        ("FATAL | Cannot find AVD system path. Please define ANDROID_SDK_ROOT", "system image"),
        ("ERROR | Broken AVD system path. Check your ANDROID_SDK_ROOT value", "ANDROID_HOME"),
        ("ERROR | Avd's CPU Architecture 'arm64' is not supported by the QEMU2 emulator on x86_64 host.", "CPU architecture"),
        ("ERROR | Running multiple emulators with the same AVD", "already-running emulator"),
    ] {
        let failure = boot_failure(DriverErrorCode::EngineFailure, "boot", "the emulator ended with exit status: 1", output, None, None);
        assert!(failure.hint.as_deref().unwrap_or("").contains(expected), "{output} -> {:?}", failure.hint);
    }

    let disk = boot_failure(
        DriverErrorCode::EngineFailure,
        "boot",
        "the emulator ended with exit status: 1",
        "INFO | CPU Acceleration: working\nNo space left on device\n",
        None,
        None,
    );
    assert!(disk.hint.as_deref().unwrap_or("").contains("disk space"));
}

#[cfg(unix)]
#[test]
fn wait_until_booted_survives_a_transient_adb_disconnect_while_child_is_alive() {
    let tracks = Arc::new(AtomicUsize::new(0));
    let seen = tracks.clone();
    let adb = FakeAdb::new(move |asked, stream| {
        if asked == "host:track-devices" {
            let n = seen.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                // Close immediately without sending a frame to simulate an ADB server restart.
                return;
            }
            let listing = "emulator-5554\tdevice\n";
            let _ = write!(stream, "{:04x}{listing}", listing.len());
        } else if asked.ends_with("getprop sys.boot_completed") {
            let _ = stream.write_all(&[packet(1, b"1\n"), packet(3, &[0])].concat());
        } else if asked.ends_with("package\0path\0android") {
            let _ = stream.write_all(b"package:/system/framework/framework-res.apk\n");
        } else if asked == "shell,v2,raw:getprop" {
            let properties =
                b"[ro.build.version.release]: [16]\n[ro.build.characteristics]: [default]\n[ro.boot.qemu.avd_name]: [e2e_api36]\n[ro.boot.qemu]: [1]\n";
            let _ = stream.write_all(&[packet(1, properties), packet(3, &[0])].concat());
        }
    });
    let mut child = Command::new("/bin/cat").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
    let _stdin = child.stdin.take();
    let log = std::env::temp_dir().join(format!("e2e-boot-test-{}.log", std::process::id()));
    std::fs::write(&log, "INFO | booting\n").unwrap();
    let result = wait_until_booted(&adb.server, "emulator-5554", Some((&mut child, &log)), &call(5000));
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_file(&log);
    let info = result.expect("boot wait should retry after transient ADB disconnect");
    assert_eq!(info.id, "emulator-5554");
    assert_eq!(info.os_version.as_deref(), Some("16"));
}

#[cfg(unix)]
#[test]
fn wait_until_booted_timeout_includes_emulator_log_tail_and_clears_stale_adb_error() {
    let tracks = Arc::new(AtomicUsize::new(0));
    let seen = tracks.clone();
    let adb = FakeAdb::new(move |asked, stream| {
        if asked == "host:track-devices" {
            if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                return;
            }
            let _ = write!(stream, "0000");
            // Keep the tracking stream open with no matching device until the call times out.
            std::thread::sleep(Duration::from_millis(1200));
        }
    });
    let mut child = Command::new("/bin/cat").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
    let _stdin = child.stdin.take();
    let log = std::env::temp_dir().join(format!("e2e-boot-timeout-{}.log", std::process::id()));
    std::fs::write(&log, "INFO | booting kernel\nINFO | still starting\n").unwrap();
    let err = wait_until_booted(&adb.server, "emulator-5554", Some((&mut child, &log)), &call(700)).unwrap_err();
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_file(&log);
    assert_eq!(err.code, DriverErrorCode::Timeout);
    assert!(err.message.contains("still starting"), "expected log tail in: {}", err.message);
    assert!(!err.message.contains("last ADB error"), "stale ADB error should be cleared: {}", err.message);
    assert!(err.hint.as_deref().unwrap_or("").contains("e2e-boot-timeout-"));
}

#[test]
fn an_emulator_whose_console_does_not_answer_may_run_any_virtual_device() {
    let avds = ["Pixel_9", "Tablet"].map(|name| Avd { name: name.into(), directory: None });
    let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
    let sources = |serial: &str| sources_of(serial, &avds, &Call::new("reserve", Duration::from_secs(5), crate::call::CancelToken::default()));
    assert_eq!(sources(&format!("emulator-{port}")), ["Pixel_9", "Tablet"]);
    assert!(sources("R5CT10ABCDE").is_empty(), "a phone runs none");
}

#[cfg(unix)]
#[test]
fn an_emulator_runs_on_after_its_boot_and_is_waited_for_when_it_ends() {
    let mut child = Command::new("/bin/cat").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
    let (input, pid) = (child.stdin.take(), child.id() as libc::pid_t);
    let waiter = reap(child).unwrap();
    assert!(!waiter.is_finished(), "it still runs");
    drop(input);
    waiter.join().unwrap();
    // SAFETY: a signal of 0 is not sent, and only asks whether the process is there. A zombie would be.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
}

#[test]
fn boots_under_way_at_once_never_share_a_port() {
    let claims = std::env::temp_dir().join(format!("e2e-ports-{}", std::process::id()));
    let reserve = || reserve_port(&claims, &[]).unwrap().unwrap();
    let held = std::thread::scope(|scope| [(); 2].map(|()| scope.spawn(reserve)).map(|boot| boot.join().unwrap()));
    // Another process has only the files in common, and any handle of its own finds them locked.
    let is_locked = |port: u16| File::open(claims.join(format!("~emulator-port-{port}.lock"))).unwrap().try_lock().is_err();
    let ports = held.each_ref().map(|(port, _)| *port);
    assert_ne!(ports[0], ports[1]);
    assert_eq!(ports.map(is_locked), [true, true]);
    drop(held);
    assert_eq!(ports.map(is_locked), [false, false], "a boot that ended leaves its port to the next one");
    std::fs::remove_dir_all(&claims).unwrap();
}

#[test]
fn an_emulator_that_never_got_its_port_leaves_the_one_that_did_alone() {
    let console = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    console.set_nonblocking(true).unwrap();
    let port = console.local_addr().unwrap().port();
    // It ends well, as the launcher on Windows does.
    let mut child = Command::new(std::env::current_exe().unwrap()).arg("--help").stdout(std::process::Stdio::null()).spawn().unwrap();
    child.wait().unwrap();
    end(&mut child, "Pixel_9", port, false, &Call::new("boot", Duration::from_secs(5), crate::call::CancelToken::default()));
    assert_eq!(console.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock, "nothing spoke to the other emulator");
}

#[test]
fn an_emulator_that_booted_leaves_a_lock_screen_unless_it_has_a_credential() {
    for (secure, left, dismissals) in [(false, true, 2), (true, false, 0)] {
        let sent = Arc::new(AtomicUsize::new(0));
        let dismissed = sent.clone();
        let adb = FakeAdb::new(move |asked, stream| {
            if asked.ends_with("window\0dismiss-keyguard") {
                dismissed.fetch_add(1, Ordering::SeqCst);
            } else if asked.ends_with("dumpsys window policy") {
                let showing = dismissed.load(Ordering::SeqCst) < 2;
                let policy = format!(
                    "    showing=false\n    KeyguardServiceDelegate\n      showing={showing}\n      inputRestricted=false\n      secure={secure}\n    Looper state:\n      secure=true\n"
                );
                let _ = stream.write_all(&[packet(1, policy.as_bytes()), packet(3, &[0])].concat());
            }
        });
        let device = adb.server.device("emulator-5554", &call(5000)).unwrap();
        assert_eq!((leave_lock_screen(&device, &call(5000)), sent.load(Ordering::SeqCst)), (Ok(left), dismissals));
    }
}

/// A clock that stands still, except that the whole grace of a refused phone passes right after it is first read.
fn grace_passes_after_the_first_look() -> impl Fn() -> Instant {
    let (began, looked) = (Instant::now(), Cell::new(false));
    move || if looked.replace(true) { began + UNTRUSTED_GRACE } else { began }
}

#[test]
fn wait_until_booted_fails_fast_on_unauthorized_or_no_permissions_phones() {
    for (state, expected_hint) in [("unauthorized", "USB debugging"), ("no permissions", "USB permissions")] {
        let listing = format!("R58M123\t{state}\n");
        let adb = FakeAdb::new(move |asked, stream| {
            if asked == "host:track-devices" {
                let _ = write!(stream, "{:04x}{listing}", listing.len());
            }
        });
        let failure = wait_until_booted_with(&adb.server, "R58M123", None, &call(10_000), grace_passes_after_the_first_look()).unwrap_err();
        assert_eq!(failure.code, DriverErrorCode::EngineFailure, "{failure:?}");
        assert!(failure.message.contains(state), "{failure:?}");
        assert!(failure.hint.as_deref().unwrap_or("").contains(expected_hint), "{failure:?}");
    }
}

#[test]
fn a_phone_that_reconnects_within_one_look_gets_the_whole_grace_again() {
    let tracked = AtomicUsize::new(0);
    let adb = FakeAdb::new(move |asked, stream| {
        let answer = if asked == "host:track-devices" {
            let states: &[&str] = if tracked.fetch_add(1, Ordering::SeqCst) == 0 { &["unauthorized", "offline", "unauthorized"] } else { &["device"] };
            let updates = states.iter().map(|state| format!("R58M123\t{state}\n"));
            updates.map(|update| format!("{:04x}{update}", update.len())).collect::<String>().into_bytes()
        } else if asked.contains("getprop sys.boot_completed") {
            [packet(1, b"1\n"), packet(3, &[0])].concat()
        } else if asked.contains("package\0path") {
            b"package:/system/framework/framework-res.apk\n".to_vec()
        } else {
            packet(3, &[0])
        };
        let _ = stream.write_all(&answer);
    });
    let booted = wait_until_booted_with(&adb.server, "R58M123", None, &call(10_000), grace_passes_after_the_first_look());
    assert_eq!(booted.map(|device| device.id), Ok("R58M123".into()));
}
