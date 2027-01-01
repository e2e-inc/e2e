//! The marks Android draws where a finger touches, for as long as a recording lasts.

use super::super::adb::{Device, Shell};
use crate::call::Call;
use crate::types::{DriverErrorCode, Outcome};
use std::time::Duration;

const READY: &str = "e2e-touches=ready";
const SHOWN: &str = "e2e-touches=shown";
/// How long a recording waits for another to put the setting back, which one that was killed does in a fraction of a second.
const TURN: Duration = Duration::from_secs(3);

/// Shows the touches from a line on its input until that ends, and then puts the setting back. ADB ends it with the connection,
/// so a host that is killed leaves the phone as it was. What the setting was is in a file too, for a phone that restarts
/// meanwhile: the next run puts that back first, which is all that one without a line does. The lock on that file keeps two
/// hosts from taking each other's change for the user's. The line is sent only to a run that has the lock, so one that gets it
/// after its host was done changes nothing.
const SHOW: &str = r#"
trap '' HUP PIPE
file=/data/local/tmp/e2e-show-touches
setting='system show_touches'
put_back() { if [ $1 = null ]; then settings delete $setting; else settings put $setting $1; fi >/dev/null && : >$file; }
exec 9>>$file || exit 1
# mksh closes fds > 2 on exec without 9>&9.
flock 9 9>&9 || exit 1
now=$(settings get $setting)
case $now in null) ;; ''|*[!0-9]*) exit 1 ;; esac
before=$(cat $file) || exit 1
case $before in null) ;; ''|*[!0-9]*) before='' ;; esac
if [ -n "$before" ] && [ $now = 1 ]; then
  put_back $before || exit 1
  now=$before
fi
echo e2e-touches=ready
read line || { : >$file; exit; }
echo $now >$file || exit 1
if settings put $setting 1; then
  echo e2e-touches=shown
  cat >/dev/null
  put_back $now
else
  put_back $now
  exit 1
fi
"#;

/// The command on the phone that shows the touches, until the phone said that the setting is back.
#[derive(Default)]
pub struct Touches(Option<Shell>);

impl Touches {
    /// A phone that turns the setting down is recorded without the marks, and so is one whose touches another host shows: it has
    /// them for as long as that does.
    pub fn show(&mut self, device: &Device, call: &Call) -> Outcome<()> {
        let shown = self.0.insert(device.start_with_input(SHOW, call)?);
        let ready = shown.line_after(READY, &call.capped(TURN));
        if ready.as_ref().is_err_and(|failure| failure.code == DriverErrorCode::Timeout) {
            call.check()?;
            self.0 = None;
            return Ok(());
        }
        match ready.and_then(|_| shown.send_line(call)).and_then(|()| shown.line_after(SHOWN, call)) {
            Err(failure) if !shown.has_exited() => Err(failure),
            _ => Ok(()),
        }
    }

    /// Waits until the setting is back. A command that could not do that, or was lost with its phone, left it to the next one.
    pub fn restore(&mut self, device: &Device, call: &Call) {
        let Some(shown) = &mut self.0 else { return };
        let ended = shown.end_input(call).is_ok() && shown.wait_end(call).is_ok_and(|output| output.code == 0);
        if ended || device.shell(SHOW, call).is_ok_and(|output| output.code == 0) {
            self.0 = None;
        }
    }
}

#[cfg(all(test, unix))]
pub mod tests;
