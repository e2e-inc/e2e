use super::*;

#[test]
fn a_permission_covers_what_old_and_new_apps_declare() {
    let photos = android_permissions(Permission::Photos).unwrap();
    assert!(photos.contains(&"android.permission.READ_MEDIA_IMAGES") && photos.contains(&"android.permission.READ_EXTERNAL_STORAGE"));
    assert_eq!(android_permissions(Permission::Reminders), android_permissions(Permission::Calendar));
    assert_eq!(android_permissions(Permission::Siri), None);
    for permission in [
        Permission::All,
        Permission::Camera,
        Permission::Microphone,
        Permission::Photos,
        Permission::Contacts,
        Permission::Notifications,
        Permission::Calendar,
        Permission::Location,
        Permission::Reminders,
        Permission::Motion,
        Permission::Siri,
        Permission::MediaLibrary,
    ] {
        let primary = android_permissions(permission).unwrap_or_default();
        for related in related_permissions(permission) {
            assert!(!primary.contains(related), "{related} must not overlap primary permissions of {permission:?}");
        }
    }
}

/// What Android 16 prints.
#[test]
fn a_command_that_failed_is_told_from_one_that_worked() {
    for complaint in [
        "Security exception: Permission android.permission.CAMERA requested by dev.app is not a changeable permission type",
        "\nException occurred while executing 'grant':\njava.lang.IllegalArgumentException: Unknown package: no.such.app",
        "Unknown command: set-wifi",
        "Error: Unknown package",
        "cmd: Can't find service: fingerprint",
    ] {
        assert!(is_complaint(complaint), "{complaint}");
    }
    for fine in ["", "Night mode: yes", "Success", "No errors"] {
        assert!(!is_complaint(fine), "{fine}");
    }
}

#[test]
fn the_app_that_opened_is_read_from_what_start_activity_prints() {
    let opened = "Starting: Intent { act=android.intent.action.VIEW dat=https://example.com/... }\nStatus: ok\nLaunchState: COLD\n\
                  Activity: com.android.chrome/com.google.android.apps.chrome.Main\nTotalTime: 312\nComplete";
    assert_eq!(started_package(opened), Ok(Some("com.android.chrome")));
    assert_eq!(started_package("Starting: Intent { dat=error://x }\nStatus: ok\nComplete"), Ok(None));
    let named = "Starting: Intent { cmp=dev.app/.ExceptionListActivity }\nStatus: ok\nActivity: dev.app/.ExceptionListActivity\nComplete";
    assert_eq!(started_package(named), Ok(Some("dev.app")));
    let refused =
        "Starting: Intent { act=android.intent.action.VIEW }\nError: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }";
    assert_eq!(started_package(refused), Err("Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }".into()));
}

#[test]
fn a_posture_is_found_by_its_whole_name() {
    let states = "Supported states: [\n  DeviceState{identifier=0, name='CLOSED', app_accessible=true},\n  DeviceState{identifier=1, name='HALF_OPENED'},\n  DeviceState{identifier=2, name='OPENED'},\n]";
    assert_eq!(
        ["CLOSED", "HALF_OPENED", "OPENED", "DEFAULT"].map(|name| device_state(states, name)),
        [Some("0".into()), Some("1".into()), Some("2".into()), None]
    );
}

#[test]
fn install_hints_explain_common_android_package_manager_failures() {
    for (answer, expected) in [
        ("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures]", "reinstall"),
        ("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]", "reinstall"),
        ("Failure [INSTALL_FAILED_NO_MATCHING_ABIS: Failed to extract native libraries]", "ABI"),
        ("Failure [INSTALL_FAILED_MISSING_SPLIT]", "universal APK"),
        ("Failure [INSTALL_FAILED_OLDER_SDK]", "minSdk"),
        ("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]", "storage"),
        ("Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]", "sign"),
        ("Failure [INSTALL_PARSE_FAILED_NOT_APK]", "incomplete or damaged"),
        ("Failure [INSTALL_FAILED_INVALID_APK: specified package com.a inconsistent with com.b]", "check its bundle id"),
    ] {
        let hint = install_hint(answer).unwrap_or_else(|| panic!("missing hint for {answer}"));
        assert!(hint.contains(expected), "{answer} -> {hint}");
    }
    assert_eq!(install_hint("Failure [INSTALL_FAILED_INTERNAL_ERROR]"), None);
}

#[test]
fn has_zip_eocd_handles_concurrent_truncation_without_panicking() {
    let path = std::env::temp_dir().join(format!("e2e-eocd-trunc-{}.apk", std::process::id()));
    std::fs::write(&path, b"PK\x03\x04").unwrap();
    let mut file = File::open(&path).unwrap();
    // Simulate a file that shrank to 4 bytes after metadata().len() reported 100 bytes.
    assert!(!has_zip_eocd(&mut file, 100).unwrap());
    let _ = std::fs::remove_file(&path);
}

#[test]
fn newest_exit_was_crash_matches_only_newest_main_process_crash_for_active_user() {
    let crash = "\
ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
  package: com.google.android.contacts
    Historical Process Exit for uid=10171
        ApplicationExitInfo #0:
          timestamp=2027-01-02 01:54:19.150 pid=12109 user=0
          process=com.google.android.contacts reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0
        ApplicationExitInfo #1:
          timestamp=2027-01-02 01:54:17.305 pid=11692 user=0
          process=com.google.android.contacts reason=10 (USER REQUESTED) subreason=21 (FORCE STOP) status=0
";
    assert!(newest_exit_was_crash(crash, "com.google.android.contacts", "0"));
    assert!(!newest_exit_was_crash(crash, "com.google.android.contacts", "10"));
    assert!(!newest_exit_was_crash(crash, "com.google.android.contacts.extra", "0"));

    let force_stop_after_crash = "\
        ApplicationExitInfo #0:
          timestamp=2027-01-02 01:54:21.171 pid=12210 user=0
          process=com.google.android.contacts reason=10 (USER REQUESTED) subreason=21 (FORCE STOP) status=0
        ApplicationExitInfo #1:
          timestamp=2027-01-02 01:54:19.150 pid=12109 user=0
          process=com.google.android.contacts reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0
";
    assert!(!newest_exit_was_crash(force_stop_after_crash, "com.google.android.contacts", "0"));

    let native_crash_after_helper = "\
        ApplicationExitInfo #0:
          timestamp=2027-01-02 01:54:21.171 pid=12211 user=0
          process=com.google.android.contacts:remote reason=10 (USER REQUESTED) status=0
        ApplicationExitInfo #1:
          timestamp=2027-01-02 01:54:19.150 pid=12109 user=0
          process=com.google.android.contacts reason=5 (APP CRASH(NATIVE)) status=11
";
    assert!(newest_exit_was_crash(native_crash_after_helper, "com.google.android.contacts", "0"));
}
