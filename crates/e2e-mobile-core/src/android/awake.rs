//! Keeps the display of a phone on for as long as a session lasts. A phone turns it off after some seconds with no touch, which
//! a slow model is enough for, and then its lock screen is what a test reads.

use super::DESCRIBE;
use super::adb::{Device, Shell};
use super::console::port_of;
use crate::call::Call;

/// Waits for a line, sets that the display stays on while the phone is plugged in, and puts that back once the input ends. ADB
/// ends it with the connection, so a host that is killed leaves the phone as it was. What the setting was is in a file too, for a
/// phone that restarts meanwhile, and the lock on that file makes the next session wait until this one put the setting back.
///
/// The value has a bit per source of power: 1 is a charger, which some computers and hubs pass for, 2 is USB, and 4 is wireless.
const STAY_ON: &str = r#"
trap '' HUP PIPE
read line || exit 0
file=/data/local/tmp/e2e-stay-awake
setting='global stay_on_while_plugged_in'
awake() { if [ "$1" = null ]; then echo 7; else echo $(($1 | 7)); fi; }
exec 9>>$file || exit 1
# mksh closes fds > 2 on exec without 9>&9.
flock 9 9>&9 || exit 1
now=$(settings get $setting)
case $now in null) ;; ''|*[!0-9]*) exit 1 ;; esac
before=$(cat $file)
case $before in null) ;; ''|*[!0-9]*) before='' ;; esac
if [ -n "$before" ] && [ "$now" = "$(awake $before)" ]; then
  saved=1
else
  before=$now
  saved=0
fi
if [ $saved = 0 ]; then echo $before >$file || exit 1; fi
if settings put $setting $(awake $before); then
  cat >/dev/null
  if [ $before = null ]; then settings delete $setting; else settings put $setting $before; fi && : >$file
elif [ $saved = 0 ]; then
  : >$file
fi
"#;

/// The command on the phone that keeps it awake.
pub struct Awake(Shell);

impl Awake {
    /// Starts the command, which changes nothing before `hold`. An emulator is left as it is.
    pub fn prepare(device: &Device, call: &Call) -> Option<Self> {
        if port_of(device.serial()).is_some() {
            return None;
        }
        device.start_with_input(STAY_ON, &call.capped(DESCRIBE)).ok().map(Self)
    }

    /// Does not wait until the phone has the setting. One that turns it down ends the command, and its display times out as before.
    pub fn hold(mut self, call: &Call) -> Option<Self> {
        self.0.send_line(call).ok().map(|()| self)
    }

    /// Waits until the phone is as it was.
    pub fn end(mut self, call: &Call) {
        let _ = self.0.end_input(call).and_then(|()| self.0.wait_end(call).map(drop));
    }
}

#[cfg(all(test, unix))]
pub mod tests;
