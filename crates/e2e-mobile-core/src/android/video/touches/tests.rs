use super::super::super::adb::tests::{FakeAdb, call, packet, read_exact};
use super::*;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// A phone whose shell runs the command for real, against a `settings` that keeps the value in a file.
pub struct Phone {
    directory: PathBuf,
    shell: AtomicU32,
    running: AtomicUsize,
}

impl Phone {
    pub fn new(value: Option<&str>) -> Arc<Self> {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let directory = std::env::temp_dir().join(format!("e2e-touches-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&directory).unwrap();
        let phone = Self { directory, shell: 0.into(), running: 0.into() };
        if let Some(value) = value {
            phone.write("value", value);
        }
        Arc::new(phone)
    }

    fn write(&self, file: &str, text: &str) {
        std::fs::write(self.directory.join(file), text).unwrap();
    }

    fn read(&self, file: &str) -> Option<String> {
        std::fs::read_to_string(self.directory.join(file)).ok().map(|text| text.trim().to_owned())
    }

    pub fn value(&self) -> Option<String> {
        self.read("value")
    }

    /// What the setting was, as long as that is still to be put back.
    fn left(&self) -> String {
        self.read("e2e-show-touches").unwrap_or_default()
    }

    /// What the setting became, one after the other.
    fn changes(&self) -> String {
        self.read("changes").unwrap_or_default().replace('\n', " ")
    }

    fn wait_until(&self, what: &str, is_so: impl Fn(&Self) -> bool) {
        let started = Instant::now();
        while !is_so(self) {
            assert!(started.elapsed() < Duration::from_secs(20), "{what} never came, and the setting is {:?}", self.value());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Ends the command at once, as a restart does.
    fn restart(&self) {
        let shell = self.shell.load(Ordering::SeqCst).to_string();
        assert!(Command::new("kill").args(["-KILL", &shell]).status().unwrap().success());
        std::fs::remove_dir(self.directory.join("lock")).unwrap();
    }

    /// Runs the command that shows the touches, and says whether it was asked to. What the file `refused` names fails once.
    pub fn serve(&self, asked: &str, stream: &mut TcpStream) -> bool {
        let Some(script) = asked.strip_prefix("shell,v2,raw:").filter(|script| script.contains("show_touches")) else { return false };
        let directory = self.directory.to_str().unwrap();
        // Not every system has `flock`.
        let phone = format!(
            r#"
cd '{directory}'
flock() {{ until mkdir lock 2>/dev/null; do [ -d '{directory}' ] || exit; sleep 0.01; done; trap 'rmdir lock' EXIT; }}
refuses() {{ [ "$(command cat refused 2>/dev/null)" = "$1" ] && rm refused; }}
cat() {{ if refuses "cat$1"; then return 1; fi; command cat "$@"; }}
settings() {{
  if refuses "$1$4"; then return 255; fi
  case $1 in
    get) command cat value 2>/dev/null || echo null ;;
    put) echo $4 >new; mv new value; echo $4 >>changes ;;
    delete) rm value; echo deleted >>changes ;;
  esac
}}
"#
        );
        let script = phone + &script.replace("/data/local/tmp", ".");
        self.running.fetch_add(1, Ordering::SeqCst);
        let mut shell = Command::new("sh").args(["-c", &script]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        self.shell.store(shell.id(), Ordering::SeqCst);
        let (mut input, mut typed) = (shell.stdin.take().unwrap(), stream.try_clone().unwrap());
        // The input ends with a packet or with the connection.
        std::thread::spawn(move || {
            while let [0, length, ..] = read_exact(&mut typed, 5)[..]
                && length > 0
            {
                let _ = input.write_all(&read_exact(&mut typed, length.into()));
            }
        });
        let (mut output, mut chunk) = (shell.stdout.take().unwrap(), [0; 64]);
        while let Ok(count @ 1..) = output.read(&mut chunk) {
            let _ = stream.write_all(&packet(1, &chunk[..count]));
        }
        if let Some(code) = shell.wait().unwrap().code() {
            let _ = stream.write_all(&packet(3, &[code as u8]));
        }
        self.running.fetch_sub(1, Ordering::SeqCst);
        true
    }
}

impl Drop for Phone {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

fn show(phone: &Arc<Phone>) -> (FakeAdb, Device, Touches) {
    let on_phone = phone.clone();
    let adb = FakeAdb::new(move |asked, stream| assert!(on_phone.serve(asked, stream)));
    let device = adb.server.device("R58M123", &call(5000)).unwrap();
    let mut touches = Touches::default();
    touches.show(&device, &call(5000)).unwrap();
    (adb, device, touches)
}

/// The end of the process that records closes the connection and says nothing, as a crash or `kill -9` does.
#[test]
fn the_setting_comes_back_as_it_was_however_the_recording_ends() {
    for before in [None, Some("0"), Some("1")] {
        for crashes in [false, true] {
            let phone = Phone::new(before);
            let (_adb, device, mut touches) = show(&phone);
            assert_eq!((phone.value().as_deref(), phone.left().as_str()), (Some("1"), before.unwrap_or("null")));
            if crashes {
                drop(touches);
                phone.wait_until("the end of the command", |phone| phone.left().is_empty());
            } else {
                touches.restore(&device, &call(5000));
            }
            assert_eq!((phone.value().as_deref(), phone.left().as_str()), (before, ""), "crashes: {crashes}");
        }
    }
}

#[test]
fn what_was_left_behind_is_put_back_after_the_next_recording_unless_the_user_changed_it() {
    for (left, now, after) in [("0", "1", Some("0")), ("null", "1", None), ("1", "0", Some("0")), ("torn", "1", Some("1"))] {
        let phone = Phone::new(Some(now));
        phone.write("e2e-show-touches", left);
        let (_adb, device, mut touches) = show(&phone);
        assert_eq!(phone.value().as_deref(), Some("1"));
        touches.restore(&device, &call(5000));
        assert_eq!((phone.value().as_deref(), phone.left().as_str()), (after, ""), "{left} was left, and {now} is set");
    }
}

#[test]
fn a_setting_that_a_restart_or_a_failure_kept_from_coming_back_is_put_back_by_another_try() {
    for restarts in [true, false] {
        let phone = Phone::new(Some("0"));
        let (_adb, device, mut touches) = show(&phone);
        if restarts {
            phone.restart();
        } else {
            phone.write("refused", "put0");
        }
        touches.restore(&device, &call(5000));
        assert_eq!((phone.value().as_deref(), phone.left().as_str()), (Some("0"), ""), "restarts: {restarts}");
    }
}

/// The setting is still 1 then, which is not the user's.
#[test]
fn what_was_left_behind_and_could_not_be_read_is_kept() {
    let phone = Phone::new(Some("1"));
    phone.write("e2e-show-touches", "0");
    phone.write("refused", "cat./e2e-show-touches");
    let (_adb, device, mut touches) = show(&phone);
    assert_eq!(phone.left(), "0");
    touches.restore(&device, &call(5000));
    assert_eq!((phone.value().as_deref(), phone.left().as_str()), (Some("0"), ""));
}

#[test]
fn a_recording_that_ends_while_another_host_shows_the_touches_never_shows_them_again() {
    let phone = Phone::new(Some("0"));
    let (_adb, device, mut first) = show(&phone);
    let (_other, same, mut second) = show(&phone);
    second.restore(&same, &call(5000));
    assert_eq!(phone.value().as_deref(), Some("1"), "the other one still records");
    first.restore(&device, &call(5000));
    phone.wait_until("the end of both commands", |phone| phone.running.load(Ordering::SeqCst) == 0);
    assert_eq!((phone.changes().as_str(), phone.left().as_str()), ("1 0", ""));
}

#[test]
fn a_recording_right_after_a_killed_one_waits_for_the_setting_and_shows_the_touches() {
    let phone = Phone::new(Some("0"));
    let (_adb, _, killed) = show(&phone);
    drop(killed);
    let (_other, device, mut touches) = show(&phone);
    assert_eq!(phone.changes(), "1 0 1");
    touches.restore(&device, &call(5000));
    assert_eq!((phone.changes().as_str(), phone.left().as_str()), ("1 0 1 0", ""));
}

#[test]
fn a_phone_that_turns_the_setting_down_is_recorded_all_the_same() {
    let phone = Phone::new(Some("0"));
    phone.write("refused", "put1");
    let (_adb, device, mut touches) = show(&phone);
    touches.restore(&device, &call(5000));
    assert_eq!((phone.value().as_deref(), phone.left().as_str()), (Some("0"), ""));
}
