//! The switch that keeps the pages of Chrome in the accessibility tree.
//!
//! Chrome counts accessibility services to tell whether anyone reads its pages, and UiAutomation is none. Chrome 133 drops a
//! page 5 s after it comes back to the front, and Chrome 160 gives none at all unless this switch is set.

use super::CLEANUP;
use super::adb::{Device, quote};
use crate::call::{Call, CancelToken};

const ARM: &str = r#"f=/data/local/tmp/chrome-command-line; s=--force-renderer-accessibility
[ "$(getprop ro.build.type)" != user ] && ! pidof "$p" >/dev/null || exit 0
[ ! -e $f.e2e ] || mv $f.e2e $f
if [ -e $f ]; then
  if [ -e $f.e2e.owned ] && [ "$(cat $f)" = "_ $s=complete" ]; then
    :
  else
    ! grep -q -e "$s" $f && [ -w $f ] && cp -p $f $f.e2e || exit 0
    w=$(cat $f); printf '%s %s\n' "${w:-_}" "$s=complete" > $f
  fi
else
  : > $f.e2e.owned && printf '_ %s\n' "$s=complete" > $f && chmod 644 $f
fi
echo armed"#;

const DISARM: &str = "f=/data/local/tmp/chrome-command-line; if [ -e $f.e2e ]; then mv $f.e2e $f; else rm -f $f; fi; rm -f $f.e2e.owned";

pub fn is_chrome(package: &str) -> bool {
    matches!(package, "com.android.chrome" | "com.chrome.beta" | "com.chrome.dev" | "com.chrome.canary" | "org.chromium.chrome")
}

/// The switch in the file that Chrome reads once as its process starts. The file is as it was again when this is dropped.
pub struct Switch(Device);

impl Switch {
    /// None when Chrome runs already, would not read the file, or has the switch from someone else.
    pub fn arm(device: &Device, package: &str, call: &Call) -> Option<Self> {
        let armed = device.shell(&format!("p={}; {ARM}", quote(package)), &call.capped(CLEANUP)).ok()?;
        (armed.text() == "armed").then(|| Self(device.clone()))
    }
}

impl Drop for Switch {
    fn drop(&mut self) {
        let _ = self.0.shell(DISARM, &Call::new("openApp", CLEANUP, CancelToken::default()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::android::adb::tests::{FakeAdb, call, packet};
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    #[test]
    fn arm_writes_switch_and_drop_restores_when_armed_and_skips_when_not() {
        assert!(is_chrome("com.android.chrome"));
        assert!(is_chrome("org.chromium.chrome"));
        assert!(!is_chrome("com.android.settings"));

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let adb = FakeAdb::new(move |asked, stream| {
            log.lock().unwrap().push(asked.to_owned());
            let reply = if asked.contains("chrome-command-line") && asked.contains("echo armed") { b"armed\n".as_slice() } else { b"" };
            let _ = stream.write_all(&[packet(1, reply), packet(3, &[0])].concat());
        });
        let device = adb.server.device("emulator-5554", &call(5000)).unwrap();
        {
            let guard = Switch::arm(&device, "com.android.chrome", &call(5000));
            assert!(guard.is_some());
        }
        let ran = seen.lock().unwrap().clone();
        assert_eq!(ran.len(), 2, "{ran:?}");
        assert!(ran[0].contains("--force-renderer-accessibility"));
        assert!(ran[1].contains("rm -f $f"));

        // When Chrome is already running or on a user build, ARM prints nothing and Drop sends no DISARM.
        let skipped = Arc::new(Mutex::new(Vec::<String>::new()));
        let log2 = skipped.clone();
        let adb2 = FakeAdb::new(move |asked, stream| {
            log2.lock().unwrap().push(asked.to_owned());
            let _ = stream.write_all(&[packet(3, &[0])].concat());
        });
        let device2 = adb2.server.device("emulator-5554", &call(5000)).unwrap();
        assert!(Switch::arm(&device2, "com.android.chrome", &call(5000)).is_none());
        assert_eq!(skipped.lock().unwrap().len(), 1);
    }
}
