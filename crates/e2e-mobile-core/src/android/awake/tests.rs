use super::super::adb::tests::{FakeAdb, call, packet, read_exact};
use super::super::agent::{Agent, tests as server};
use super::super::protocol::{Arguments, Operation};
use super::*;
use std::io::Write;
use std::net::{Shutdown, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The setting of a phone whose shell runs the command for real, against a `settings` that keeps the value in a file.
pub struct Settings {
    directory: PathBuf,
    refuses: bool,
    /// Stands in for `flock`, which not every system has.
    lock: Mutex<()>,
}

impl Settings {
    pub fn new(value: Option<&str>, refuses: bool) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let directory = std::env::temp_dir().join(format!("e2e-awake-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&directory).unwrap();
        if let Some(value) = value {
            std::fs::write(directory.join("value"), value).unwrap();
        }
        Self { directory, refuses, lock: Mutex::new(()) }
    }

    fn read(&self, file: &str) -> Option<String> {
        std::fs::read_to_string(self.directory.join(file)).ok().map(|text| text.trim().to_owned())
    }

    pub fn value(&self) -> Option<String> {
        self.read("value")
    }

    /// What the setting became, one after the other.
    pub fn changes(&self) -> String {
        self.read("changes").unwrap_or_default().replace('\n', " ")
    }

    pub fn wait_for(&self, value: Option<&str>) {
        let started = Instant::now();
        while self.value().as_deref() != value {
            assert!(started.elapsed() < Duration::from_secs(20), "the setting is {:?} and not {value:?}", self.value());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Runs the command that keeps the phone awake, and says whether it was asked to.
    pub fn serve(&self, asked: &str, stream: &mut TcpStream) -> bool {
        let Some(script) = asked.strip_prefix("shell,v2,raw:").filter(|script| script.contains("stay_on_while_plugged_in")) else { return false };
        let directory = self.directory.to_str().unwrap();
        let put = if self.refuses { "return 255" } else { "echo $4 >new; mv new value; echo $4 >>changes" };
        let phone = format!(
            "cd '{directory}'; flock() {{ :; }}; settings() {{ case $1 in get) cat value 2>/dev/null || echo null;; put) {put};; delete) rm value; echo deleted >>changes;; esac; }}\n"
        );
        let script = phone + &script.replace("/data/local/tmp", ".");
        let mut shell = Command::new("sh").args(["-c", &script]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let mut input = shell.stdin.take().unwrap();
        let mut locked = None;
        // The input ends with a packet or with the connection.
        while let [0, length, ..] = read_exact(stream, 5)[..]
            && length > 0
        {
            locked.get_or_insert_with(|| self.lock.lock().unwrap());
            let _ = input.write_all(&read_exact(stream, length.into()));
        }
        drop(input);
        let code = shell.wait().unwrap().code().unwrap();
        let _ = stream.write_all(&packet(3, &[code as u8]));
        true
    }
}

impl Drop for Settings {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

fn hold(settings: &Arc<Settings>) -> Awake {
    let on_phone = settings.clone();
    let adb = FakeAdb::new(move |asked, stream| assert!(on_phone.serve(asked, stream)));
    let phone = adb.server.device("R58M123", &call(5000)).unwrap();
    Awake::prepare(&phone, &call(5000)).and_then(|awake| awake.hold(&call(5000))).unwrap()
}

/// The end of the process that holds it closes the connection and says nothing, as a crash or `kill -9` does.
#[test]
fn the_setting_comes_back_as_it_was_however_the_hold_on_it_ends() {
    for (before, awake) in [(None, "7"), (Some("0"), "7"), (Some("8"), "15")] {
        for crashes in [false, true] {
            let settings = Arc::new(Settings::new(before, false));
            let held = hold(&settings);
            settings.wait_for(Some(awake));
            if crashes {
                drop(held);
                settings.wait_for(before);
            } else {
                held.end(&call(5000));
                assert_eq!(settings.value().as_deref(), before);
            }
        }
    }
}

/// A phone that restarts ends the command before it puts anything back.
#[test]
fn what_a_restart_left_behind_is_put_back_by_the_next_hold_unless_the_user_changed_it() {
    for (left, now, after) in [("0", "7", Some("0")), ("null", "7", None), ("0", "1", Some("1"))] {
        let settings = Arc::new(Settings::new(Some(now), false));
        std::fs::write(settings.directory.join("e2e-stay-awake"), left).unwrap();
        hold(&settings).end(&call(5000));
        assert_eq!(settings.value().as_deref(), after, "{left} was left, and {now} is set");
    }
}

/// The phone puts its setting back when a cable slips, and the session starts its server again once that is in.
#[test]
fn a_phone_whose_server_is_started_again_is_kept_awake_again() {
    let settings = Arc::new(Settings::new(Some("0"), false));
    let (on_phone, died) = (settings.clone(), AtomicBool::new(false));
    let adb = FakeAdb::new(move |asked, stream| match asked {
        "sync:" => server::take_push(stream),
        shell if shell.contains("app_process") => server::host_until_closed(stream),
        link if link.starts_with("localabstract:") => {
            while let Some((id, operation, _)) = server::request(stream) {
                if operation != Operation::Hello as u8 && !died.swap(true, Ordering::SeqCst) {
                    let _ = stream.shutdown(Shutdown::Both);
                }
                server::answer(stream, id, 0, false, &server::hello());
            }
        }
        other => {
            on_phone.serve(other, stream);
        }
    });
    let (mut agent, _) = Agent::start(adb.server.device("R58M123", &call(5000)).unwrap(), &call(5000)).unwrap();
    settings.wait_for(Some("7"));
    agent.request(Operation::Foreground, &Arguments::default(), &call(5000)).unwrap();
    agent.let_sleep(&call(5000));
    assert_eq!(settings.changes(), "7 0 7 0");
}
