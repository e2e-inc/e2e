use super::cli::tests::{kill, started};
use super::instance::{Instance, Instances};
use super::secrets::{Ime, Secrets};
use super::server::Server;
use super::session::ApksimSession;
use super::socket::Control;
use super::tree::{FieldId, Frames, Views, cover, listed, read};
use super::*;
use crate::android::adb::tests::call;
use crate::android::input::{FOCUS, Screen, keycode};
use crate::android::protocol::tests::Wire;
use crate::android::protocol::{self, Arguments, Node, Operation, bits};
use crate::android::tree::shown_nodes;
use crate::call::CancelToken;
use crate::driver::MobileSession;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const COMPOSE: &[u8] = include_bytes!("fixtures/comp-dump-views.reply");
const REACT_NATIVE: &[u8] = include_bytes!("fixtures/login-dump-views.reply");
const WEB: &[u8] = include_bytes!("fixtures/web-dump-views.reply");
const ALERT: &[u8] = include_bytes!("fixtures/alert-dump-views.reply");
const ALERT_WINDOWS: &[u8] = include_bytes!("fixtures/alert-windows.reply");
const LAYERS: &[u8] = include_bytes!("fixtures/comp-layers.reply");
const SECURE_IME: &[u8] = include_bytes!("fixtures/secure-input_ime.reply");
const UNKNOWN_COMMAND: &[u8] = include_bytes!("fixtures/comp-bogus.reply");

/// What a captured answer holds after its header.
fn payload(reply: &[u8]) -> &[u8] {
    let end = reply.iter().position(|byte| *byte == b'\n').unwrap();
    assert_eq!(reply[..end], *format!("OK {}", reply.len() - end - 1).as_bytes());
    &reply[end + 1..]
}

fn ok(payload: impl AsRef<[u8]>) -> Vec<u8> {
    [format!("OK {}\n", payload.as_ref().len()).as_bytes(), payload.as_ref()].concat()
}

/// The instances of a test, in a directory whose path is short enough for a socket, which `TMPDIR` may not be.
struct Home(PathBuf);

/// One that only its user writes in, whatever this user lets others do by default.
fn own_directory(path: &Path) {
    std::fs::DirBuilder::new().recursive(true).mode(0o755).create(path).unwrap();
}

impl Home {
    fn new() -> Self {
        static HOMES: AtomicU64 = AtomicU64::new(0);
        let root = PathBuf::from(format!("/tmp/e2e-as{}-{}", std::process::id(), HOMES.fetch_add(1, Ordering::Relaxed)));
        own_directory(&root.join("run"));
        Self(root)
    }

    fn instances(&self) -> Instances {
        Instances::at(self.0.clone())
    }

    fn create(&self, name: &str) -> Instance {
        own_directory(&self.0.join("run").join(name));
        self.instances().instance(name, &call(5000)).unwrap()
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An engine that answers from a script, one connection at a time as the real one does.
struct FakeEngine {
    home: Home,
    asked: Arc<Mutex<Vec<String>>>,
}

impl FakeEngine {
    fn new(mut answer: impl FnMut(&str, &mut UnixStream) + Send + 'static) -> Self {
        let home = Home::new();
        let listener = UnixListener::bind(home.create("demo").directory.join("control.sock")).unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() || line.is_empty() {
                    continue;
                }
                let command = line.strip_suffix('\n').expect("a command is one whole line");
                log.lock().unwrap().push(command.to_owned());
                answer(command, &mut stream);
            }
        });
        Self { home, asked }
    }

    /// One that answers each command with a whole reply.
    fn replying(mut reply: impl FnMut(&str) -> Vec<u8> + Send + 'static) -> Self {
        Self::new(move |command, stream| {
            let _ = stream.write_all(&reply(command));
        })
    }

    fn control(&self) -> Control {
        self.home.create("demo").control()
    }

    fn session(&self) -> ApksimSession {
        ApksimSession::open(self.home.create("demo"), AndroidCoordinates::Px, &call(5000)).unwrap()
    }

    /// The commands that change something.
    fn changes(&self) -> Vec<String> {
        let reads = ["ping", "dump-views", "windows", "layers", "input ime", "screenshot"];
        self.asked.lock().unwrap().iter().filter(|command| !reads.contains(&command.as_str())).cloned().collect()
    }
}

fn found(views: &Views, matches: impl Fn(&Node) -> bool) -> Vec<&Node> {
    views.tree.windows.iter().flat_map(|window| &window.nodes).filter(|node| matches(node)).collect()
}

fn named_node<'a>(views: &'a Views, id: &str) -> &'a Node {
    let nodes = found(views, |node| node.resource_id.as_deref() == Some(id));
    assert_eq!(nodes.len(), 1, "{id}");
    nodes[0]
}

fn views_of(reply: &[u8]) -> Views {
    read(payload(reply), &call(5000)).unwrap()
}

fn texts(snapshot: &RawSnapshot) -> String {
    serde_json::to_string(&snapshot.nodes).unwrap()
}

const WHOLE: SnapshotParams = SnapshotParams { interactive_only: false };

#[test]
fn an_answer_is_read_whole_however_it_is_cut() {
    let image: Vec<u8> = (0..200_000u32).flat_map(u32::to_le_bytes).collect();
    let sent = image.clone();
    let engine = FakeEngine::new(move |_, stream| {
        let reply = ok(&sent);
        for part in [&reply[..1], &reply[1..5], &reply[5..12], &reply[12..]] {
            stream.write_all(part).unwrap();
        }
        // What follows the payload is no part of it.
        let _ = stream.write_all(b"more");
    });
    assert!(engine.control().read("screenshot", &call(5000)).unwrap() == image);
}

#[test]
fn an_answer_that_cannot_be_used_says_whether_the_command_may_have_run() {
    use DriverErrorCode::*;
    let refused = |reason: &str| format!("ERR {reason}\n").into_bytes();
    for (reply, code, delivered) in [
        (Vec::new(), AppNotOpen, true),
        (b"OK 10\nshort".to_vec(), AppNotOpen, true),
        (b"OK many\n".to_vec(), EngineFailure, true),
        (b"OK 99999999999\n".to_vec(), EngineFailure, true),
        (vec![b'x'; 4096], EngineFailure, true),
        (refused("point is off the display"), EngineFailure, true),
        (refused("no app process in this instance"), AppNotOpen, false),
    ] {
        let shown = String::from_utf8_lossy(&reply[..reply.len().min(40)]).into_owned();
        let engine = FakeEngine::replying(move |_| reply.clone());
        let failure = engine.control().act("input tap 1 1", &call(5000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (code, delivered), "{shown}");
    }
    let engine = FakeEngine::replying(|_| UNKNOWN_COMMAND.to_vec());
    let failure = engine.control().read("bogus", &call(5000)).unwrap_err();
    assert_eq!(failure.message, "test: the apksim engine refused `bogus`: unknown command 'bogus' (try help)");
}

#[test]
fn an_engine_that_is_not_there_was_sent_nothing() {
    let home = Home::new();
    let instance = home.create("demo");
    let failure = instance.control().act("back", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
    // The socket of an engine that was killed stays on the disk.
    drop(UnixListener::bind(instance.directory.join("control.sock")).unwrap());
    let failure = instance.control().act("back", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
}

#[test]
fn a_text_that_a_field_refuses_fails_and_is_not_repeated() {
    let command = r#"input text "hunter2""#;
    for reply in [ok("editor=TextField inputType=0x81 text=\"hunter2\" FAILED\n"), b"ERR bad argument: \"hunter2\"\n".to_vec()] {
        let engine = FakeEngine::replying(move |_| reply.clone());
        let failure = engine.control().deliver(command, || DriverFailure::engine("no field takes it"), &call(5000)).unwrap_err();
        assert!(failure.delivered);
        assert!(!format!("{failure:?}").contains("hunter2"), "{failure:?}");
    }
    let engine = FakeEngine::replying(|_| ok("text=\"FAILED\" inputType=0x1 ok\n"));
    assert!(engine.control().deliver(command, || DriverFailure::engine("no field takes it"), &call(5000)).is_ok(), "only the last word is the verdict");
}

#[test]
fn a_command_is_one_line() {
    let engine = FakeEngine::replying(|_| ok("ok"));
    let failure = engine.control().act("input key ENTER\nquit", &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::InvalidArgument, false));
    assert!(engine.changes().is_empty());
}

#[test]
fn an_engine_that_hangs_holds_no_call_past_its_cancel_or_deadline() {
    let token = CancelToken::default();
    let (cancel, mut held) = (token.clone(), Vec::new());
    let engine = FakeEngine::new(move |command, stream| {
        held.push(stream.try_clone().unwrap());
        if command == "back" {
            cancel.cancel();
        }
    });
    let long = Call::new("test", Duration::from_secs(60), token);
    let cancelled = engine.control().act("back", &long).unwrap_err();
    assert_eq!((cancelled.code, cancelled.delivered), (DriverErrorCode::Cancelled, true));
    let late = engine.control().act("input tap 1 1", &call(50)).unwrap_err();
    assert_eq!((late.code, late.delivered), (DriverErrorCode::Timeout, true));
    let asked = Instant::now();
    assert_eq!(engine.control().answers(&call(60_000)), Ok(false));
    assert!(asked.elapsed() < Duration::from_secs(30), "a ping has a limit of its own");
}

#[test]
fn an_engine_that_takes_no_connection_holds_no_call() {
    let home = Home::new();
    let instance = home.create("demo");
    let listener = UnixListener::bind(instance.directory.join("control.sock")).unwrap();
    // SAFETY: the socket is open. It listens already, and this makes its queue short.
    assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 1) }, 0);
    let control = instance.control();
    // Each leaves a connection behind that nobody takes, until the queue is full and the command does not go out.
    let budget = if cfg!(target_os = "linux") { 50 } else { 1_000 };
    let full = (0..50).map(|_| control.act("back", &call(budget)).unwrap_err()).find(|failure| !failure.delivered).unwrap();
    assert_eq!(full.code, if cfg!(target_os = "linux") { DriverErrorCode::Timeout } else { DriverErrorCode::AppNotOpen });
    assert_eq!(control.answers(&call(60_000)), Ok(false));
    // macOS does not tell a full queue from no engine at all.
    assert_eq!(control.listens(), cfg!(target_os = "linux"));

    let token = CancelToken::default();
    token.cancel();
    let cancelled = control.act("back", &Call::new("test", Duration::from_secs(60), token)).unwrap_err();
    assert_eq!((cancelled.code, cancelled.delivered), (DriverErrorCode::Cancelled, false));

    let (engine, _) = started(&home.0.join("cli"));
    let asked = Instant::now();
    engine.stop(&instance, None, &call(60_000));
    assert!(asked.elapsed() < Duration::from_secs(30), "an engine that takes no `quit` is killed");
}

#[test]
fn a_session_ends_its_own_app_and_none_that_took_its_place() {
    let (sender, app) = std::sync::mpsc::channel();
    let engine = FakeEngine::replying(move |command| {
        if command == "quit" {
            kill(app.recv().unwrap());
        }
        ok("ok\n")
    });
    let session = |directory: &str| {
        let (own, pid) = started(&engine.home.0.join(directory));
        let mut session = engine.session();
        session.engine = Some(own);
        (session, pid)
    };
    let (mut replaced, pid) = session("replaced");
    kill(pid);
    let waiting = call(30_000);
    while !replaced.engine.as_ref().unwrap().has_ended() {
        waiting.wait(Duration::from_millis(5)).expect("the app ends");
    }
    replaced.close(&call(5000)).unwrap();
    assert!(engine.changes().is_empty());

    let (mut running, pid) = session("running");
    sender.send(pid).unwrap();
    running.close(&call(5000)).unwrap();
    assert_eq!(engine.changes(), ["quit"]);
}

#[test]
fn an_app_that_crashed_is_told_with_its_reason_though_its_engine_ends_a_moment_later() {
    // The app is gone: nothing answers but the engine, which hangs up.
    let engine = FakeEngine::new(|command, stream| {
        if command == "ping" {
            let _ = stream.write_all(b"ERR no\n");
        }
    });
    let mut session = engine.session();
    let (own, pid) = started(&engine.home.0.join("cli"));
    session.engine = Some(own);
    let asked = Instant::now();
    let unexplained = session.snapshot(&WHOLE, &call(250)).unwrap_err();
    let waited = asked.elapsed();
    assert!(unexplained.code == DriverErrorCode::AppNotOpen && !unexplained.message.contains("crashed"), "{unexplained:?}");
    assert!(waited < Duration::from_secs(1), "a call with 250 ms for the app waited {waited:?} for its engine to end");

    std::fs::write(engine.home.create("demo").crash_report(), "reason: fatal signal 11 (SIGSEGV)\n----- log -----\n").unwrap();
    let ending = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        kill(pid);
    });
    let failure = session.snapshot(&WHOLE, &call(5000)).unwrap_err();
    ending.join().unwrap();
    assert!(failure.code == DriverErrorCode::AppNotOpen && failure.message.ends_with("; it crashed: fatal signal 11 (SIGSEGV)"), "{failure:?}");
}

#[test]
fn a_call_that_is_over_ends_no_app() {
    let engine = FakeEngine::replying(|_| ok("ok\n"));
    let mut session = engine.session();
    session.engine = Some(started(&engine.home.0.join("cli")).0);
    let failure = session.stop(&call(0)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert!(engine.changes().is_empty() && session.engine.as_ref().is_some_and(|engine| !engine.has_ended()));
    drop(session.engine.take());
}

#[test]
fn a_warm_link_brought_to_front_retries_with_clear_and_single_top() {
    let deliver_retry = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let retry_ok = deliver_retry.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        "dumpsys activity activities" => ok("mResumedActivity: ActivityRecord{1 u0 dev.app/.Main t1}\n"),
        command if command.starts_with("am ") && command.contains("0x24000000") && retry_ok.load(Ordering::SeqCst) => {
            ok("Warning: Activity not started, intent has been delivered to currently running top-most instance.\nStatus: ok\n")
        }
        command if command.starts_with("am ") => ok("Warning: Activity not started, its current task has been brought to the front\nStatus: ok\n"),
        _ => ok("ok\n"),
    });
    let app_dir = engine.home.create("demo").directory.join("data/app/dev.app-abc");
    std::fs::create_dir_all(&app_dir).unwrap();
    std::fs::write(app_dir.join("base.apk"), b"").unwrap();
    let mut session = engine.session();
    let params = AppOpenParams {
        bundle_id: Some("dev.app".into()),
        url: Some("demo://login".into()),
        relaunch: false,
        arguments: Vec::new(),
        environment: Default::default(),
    };
    session.open_app(&params, &call(5000)).unwrap();
    let am: Vec<_> = engine.changes().into_iter().filter(|command| command.starts_with("am ")).collect();
    assert_eq!(am.len(), 2, "a warm link brought to front retries with CLEAR_TOP | SINGLE_TOP: {am:?}");
    assert!(!am[0].contains("0x24000000") && am[1].contains("\"-f\",\"0x24000000\""));

    // If the retry still only brings the task forward without delivering the link, fail as delivered.
    deliver_retry.store(false, Ordering::SeqCst);
    let refused = session.open_app(&params, &call(5000)).unwrap_err();
    assert_eq!((refused.code, refused.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn close_app_kills_a_hung_own_engine_only_for_its_own_package() {
    let home = Home::new();
    let instance = home.create("demo");
    let socket = instance.directory.join("control.sock");
    let mut session = ApksimSession::open(instance, AndroidCoordinates::Px, &call(5000)).unwrap();
    let (own, _) = started(&home.0.join("cli"));
    session.engine = Some(own);
    session.hosted = Some(("dev.hung".into(), None));
    // Hang every `dumpsys` without replying; drop the socket once `stop` sends `quit` so it mirrors the killed engine.
    let listener = UnixListener::bind(&socket).unwrap();
    let holder = std::thread::spawn(move || {
        let mut held = Vec::new();
        while let Ok((mut stream, _)) = listener.accept() {
            let mut line = String::new();
            let _ = std::io::BufReader::new(&mut stream).read_line(&mut line);
            if line.trim() == "quit" {
                break;
            }
            held.push(stream);
        }
    });

    // Closing a different package must not kill our hung engine.
    session.close_app("dev.other", &call(5000)).unwrap();
    assert!(session.engine.as_ref().is_some_and(|engine| !engine.has_ended()), "hung engine for dev.hung stayed alive");

    // Closing the hung app itself terminates it after QUITS instead of waiting the full call timeout.
    session.close_app("dev.hung", &call(10_000)).unwrap();
    assert!(session.engine.is_none());
    let _ = holder.join();
}

#[test]
fn instances_are_found_by_their_sockets_and_only_where_no_other_user_writes() {
    let engine = FakeEngine::replying(|_| ok("pong\n"));
    let home = &engine.home;
    home.create("off");
    for odd in [".hidden", "-rf", "123"] {
        std::fs::create_dir(home.0.join("run").join(odd)).unwrap();
    }
    std::os::unix::fs::symlink(home.0.join("run/demo"), home.0.join("run/linked")).unwrap();
    for (name, mode) in [("open", 0o757), ("shared", 0o775)] {
        std::fs::set_permissions(home.create(name).directory, PermissionsExt::from_mode(mode)).unwrap();
    }
    assert_eq!(home.instances().found(&call(5000)).unwrap(), [("demo".to_owned(), true), ("off".to_owned(), false)]);
    for refused in ["linked", "open", "shared"] {
        assert_eq!(home.instances().instance(refused, &call(5000)).err().map(|failure| failure.code), Some(DriverErrorCode::InvalidConfig), "{refused}");
    }
    // When several directories are group-writable, one error lists all three quoted paths in `chmod go-w --`.
    let nested = Home::new();
    let open = nested.create("open");
    let runs = nested.0.join("run");
    for path in [&nested.0, &runs, &open.directory] {
        std::fs::set_permissions(path, PermissionsExt::from_mode(0o775)).unwrap();
    }
    let failure = nested.instances().instance("open", &call(5000)).err().unwrap();
    let hint = failure.hint.as_deref().unwrap_or_default();
    let expected = format!(
        "chmod go-w -- {} {} {}",
        crate::android::adb::quote(&nested.0.display().to_string()),
        crate::android::adb::quote(&runs.display().to_string()),
        crate::android::adb::quote(&open.directory.display().to_string()),
    );
    assert!(hint.contains(&expected), "expected {expected:?} in {hint:?}");
}

#[test]
fn a_device_id_leads_to_no_directory_but_an_instance() {
    for id in ["apksim:", "apksim:../demo", "apksim:a/b", "apksim:-rf", "apksim:42", "apksim:a b"] {
        assert_eq!(named(id, &call(5000)).map_err(|failure| failure.code), Err(DriverErrorCode::InvalidConfig), "{id}");
    }
    assert_eq!(named("apksim:demo-2.x", &call(5000)), Ok("demo-2.x"));
}

#[test]
fn a_root_that_is_no_whole_path_still_gives_the_server_a_socket_file() {
    let instance = Instances::at("e2e-apksim-no-such-root".into()).instance("demo", &call(5000)).unwrap();
    assert!(instance.server_socket().is_absolute(), "the server listens at {}", instance.server_socket().display());
}

#[test]
fn the_reason_of_a_crash_is_told_and_its_log_is_not() {
    let home = Home::new();
    let instance = home.create("demo");
    let before = instance.last_report();
    std::fs::write(instance.crash_report(), "package: dev.app\nreason: SIGSEGV at 0x2b8\n----- log -----\nreason: typed hunter2\n").unwrap();
    assert!(instance.last_report() != before);
    assert_eq!(instance.crash_reason().as_deref(), Some("SIGSEGV at 0x2b8"));
    std::fs::write(instance.crash_report(), "package: dev.app\n----- log -----\nreason: typed hunter2\n").unwrap();
    assert_eq!(instance.crash_reason(), None);
}

#[test]
fn clearing_an_app_removes_links_and_not_what_they_lead_to() {
    let home = Home::new();
    let instance = home.create("demo");
    let data = instance.directory.join("data/data/dev.app");
    let shared_data = instance.directory.join("sdcard/Android/data/dev.app");
    let shared_media = instance.directory.join("sdcard/Android/media/dev.app");
    let shared_obb = instance.directory.join("sdcard/Android/obb/dev.app");
    for dir in [&data.join("files"), &shared_data, &shared_media, &shared_obb] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(shared_data.join("cache"), "").unwrap();
    std::fs::write(shared_media.join("photo"), "").unwrap();
    std::fs::write(shared_obb.join("assets.obb"), "").unwrap();
    let outside = home.0.join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("kept"), "").unwrap();
    std::os::unix::fs::symlink(&outside, data.join("link")).unwrap();
    instance.clear_data("dev.app").unwrap();
    assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
    assert_eq!(std::fs::read_dir(&shared_data).unwrap().count(), 0);
    assert_eq!(std::fs::read_dir(&shared_media).unwrap().count(), 0);
    assert!(shared_obb.join("assets.obb").exists(), "OBB storage is preserved like pm clear");
    // The app's own directory or `sdcard` can be a link too, and neither causes a partial wipe.
    std::os::unix::fs::symlink(&outside, instance.directory.join("data/data/dev.linked")).unwrap();
    assert!(instance.clear_data("dev.linked").is_err());
    std::fs::write(data.join("intact"), "").unwrap();
    std::fs::remove_dir_all(instance.directory.join("sdcard")).unwrap();
    std::os::unix::fs::symlink(&outside, instance.directory.join("sdcard")).unwrap();
    assert!(instance.clear_data("dev.app").is_err());
    assert!(data.join("intact").exists(), "a symlinked sdcard fails before wiping data/data");
    assert!(outside.join("kept").exists());
}

#[test]
fn a_compose_screen_becomes_the_tree_of_a_device() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => COMPOSE.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let mut session = ApksimSession::open(engine.home.create("demo"), AndroidCoordinates::Dp, &call(5000)).unwrap();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    let node = |id: &str| screen.nodes.iter().find(|node| node.identifier.as_deref() == Some(id)).unwrap();
    assert_eq!((screen.app_bundle_id.as_deref(), screen.scale, screen.unit), (Some("dev.e2e.examples.compose"), 2.625, CoordinateUnit::Dp));
    assert_eq!(
        (node("name").role.as_str(), node("name").rect),
        ("android.widget.EditText", Rect { x: 24.0, y: 733.0 / 2.625, width: 954.0 / 2.625, height: 56.0 })
    );
    assert_eq!((node("greet").role.as_str(), node("greet").rect.center()), ("android.widget.Button", Point { x: 540.0 / 2.625, y: 985.0 / 2.625 }));
}

#[test]
fn a_view_with_no_name_has_no_id_and_a_library_class_is_the_one_it_extends() {
    let views = views_of(REACT_NATIVE);
    assert!(found(&views, |node| node.resource_id.as_deref().is_some_and(|id| id.starts_with('#'))).is_empty());
    let submit = found(&views, |node| node.text.as_deref() == Some("Submit"));
    assert_eq!(submit.iter().map(|node| node.class.as_deref()).collect::<Vec<_>>(), [Some("android.widget.TextView")]);
    let keys: Vec<_> = views.fields.iter().map(|field| field.key.as_ref().map(|(_, id)| id.clone())).collect();
    assert_eq!(keys, ["#0xcc", "#0xd2", "#0xe2"].map(|id| Some(FieldId::Named(id.into()))), "the number still tells one field from another");
}

#[test]
fn a_web_view_whose_page_is_unknown_is_partial() {
    let views = views_of(WEB);
    let page = found(&views, |node| node.class.as_deref() == Some("android.webkit.WebView"));
    assert_eq!(page.iter().map(|node| node.has(bits::PARTIAL)).collect::<Vec<_>>(), [true]);
}

#[test]
fn a_dialog_covers_the_screen_and_compose_repeats_nothing() {
    let mut views = views_of(ALERT);
    named_node(&views, "agree");
    cover(&mut views.tree, &listed(payload(ALERT_WINDOWS), &call(5000)).unwrap());
    let dialog = &views.tree.windows[1];
    assert_eq!((dialog.bounds.left, dialog.bounds.right), (28, 1052));
    assert_eq!((dialog.touchable.left, dialog.touchable.top, dialog.touchable.right, dialog.touchable.bottom), (0, 0, 1080, 2400));
}

#[test]
fn a_field_after_a_compose_button_is_still_found_in_the_tree() {
    fn turn(view: &mut Value) {
        if let Some(children) = view.get_mut("children").and_then(Value::as_array_mut) {
            children.iter_mut().for_each(turn);
            children.reverse();
        }
    }
    let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
    turn(&mut dump["windows"][0]["root"]);
    let views = read(dump.to_string().as_bytes(), &call(5000)).unwrap();
    let ids: Vec<_> = views.fields.iter().map(|field| views.tree.windows[field.window].nodes[field.node].resource_id.as_deref()).collect();
    assert_eq!(ids, [Some("name")]);
}

#[test]
fn a_compose_switch_and_tab_have_their_role_and_other_controls_keep_theirs() {
    let element = |id: i64, class: &str, checked: Option<bool>, children: Vec<Value>| {
        let mut element = json!({ "class": class, "virtualId": id, "bounds": [0, 0, 100, 100], "shown": true, "enabled": true, "children": children });
        if let Some(checked) = checked {
            element["checked"] = checked.into();
        }
        element
    };
    let named = |id: i64, class: &str, checked| element(id, "android.view.View", checked, vec![element(id + 1_000_000_000, class, None, vec![])]);
    let tab = |id: i64, how: &str| {
        let mut tab = named(id, "android.view.View", None);
        tab[how] = true.into();
        tab
    };
    let root = element(
        1,
        "android.view.ViewGroup",
        None,
        vec![
            named(2, "android.view.View", Some(true)),
            named(3, "android.widget.CheckBox", Some(false)),
            named(4, "android.view.View", None),
            element(5, "android.view.View", Some(true), vec![element(6, "android.view.View", None, vec![])]),
            tab(7, "clickable"),
            tab(8, "selected"),
        ],
    );
    let screen = json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 });
    let dump = json!({ "display": screen, "windows": [{ "type": 1, "frame": [0, 0, 1080, 2400], "appDisplay": screen, "root": root }] });
    let views = read(dump.to_string().as_bytes(), &call(5000)).unwrap();
    let roles: Vec<_> = views.tree.windows[0].nodes[1..].iter().map(|node| (node.class.as_deref().unwrap(), node.role_description.as_deref())).collect();
    const VIEW: (&str, Option<&str>) = ("android.view.View", None);
    const TAB: (&str, Option<&str>) = ("android.view.View", Some("Tab"));
    assert_eq!(roles, [("android.view.View", Some("Switch")), ("android.widget.CheckBox", None), VIEW, VIEW, VIEW, VIEW, TAB, TAB]);
}

#[test]
fn a_window_that_has_no_place_yet_is_no_part_of_the_screen() {
    let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
    let popup = json!({ "name": "PopupDecorView@1", "title": "PopupWindow:1", "type": 1002, "root": { "class": "android.view.View", "shown": true } });
    dump["windows"].as_array_mut().unwrap().insert(0, popup);
    let views = read(dump.to_string().as_bytes(), &call(5000)).unwrap();
    assert_eq!(views.tree.windows.len(), 1);
}

#[test]
fn a_deep_tree_is_read_and_an_endless_one_refused() {
    let nested = |depth: usize| {
        let mut dump = String::from(r#"{"display":{"width":1080,"height":2400,"rotation":0},"windows":[{"type":1,"frame":[0,0,1080,2400],"root":"#);
        dump.push_str(&r#"{"shown":true,"children":["#.repeat(depth));
        dump.push_str(&"]}".repeat(depth));
        dump.push_str("}]}");
        read(dump.as_bytes(), &call(60_000)).map(|views| views.tree.windows[0].nodes.len()).map_err(|failure| failure.code)
    };
    assert_eq!(nested(1_500), Ok(1_500));
    assert_eq!(nested(100_000), Err(DriverErrorCode::EngineFailure));
}

#[test]
fn a_screen_is_read_again_until_the_app_followed_a_turn() {
    let mut looks = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => {
            looks += 1;
            let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
            let turned = json!({ "width": 2400, "height": 1080, "densityDpi": 420, "rotation": 90 });
            dump["display"] = turned.clone();
            if looks > 2 {
                dump["windows"][0]["appDisplay"] = turned;
                dump["windows"][0]["title"] = "dev.turned/dev.turned.Main".into();
            }
            ok(dump.to_string())
        }
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let screen = engine.session().snapshot(&WHOLE, &call(5000)).unwrap();
    assert_eq!((screen.app_bundle_id.as_deref(), screen.orientation), (Some("dev.turned"), Orientation::LandscapeLeft));
}

#[test]
fn a_turn_waits_for_the_screen_to_settle_and_uses_its_natural_orientation() {
    let mut rotated = false;
    let mut post_turn_dumps = 0u32;
    let frames = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_frames = frames.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "rotate 270" => {
            rotated = true;
            ok("ok\n")
        }
        "dump-views" => {
            let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
            // A landscape-natural display: rotation 0 is landscape, rotation 270 is portrait.
            let display = if rotated {
                post_turn_dumps += 1;
                json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 270 })
            } else {
                json!({ "width": 2400, "height": 1080, "densityDpi": 420, "rotation": 0 })
            };
            dump["display"] = display.clone();
            if rotated && post_turn_dumps == 1 {
                // Simulate activity recreate dropping windows for one read.
                dump["windows"] = json!([]);
            } else {
                dump["windows"][0]["appDisplay"] = display;
            }
            ok(dump.to_string())
        }
        "layers" => {
            let current = if rotated && post_turn_dumps >= 2 {
                let n = frames.load(Ordering::SeqCst);
                if n < 4 {
                    frames.store(n + 1, Ordering::SeqCst);
                    n + 1
                } else {
                    n
                }
            } else {
                0
            };
            ok(json!({ "root": { "id": 0, "buffer": { "frame": current } } }).to_string())
        }
        _ => SECURE_IME.to_vec(),
    });
    let mut session = engine.session();
    let started = Instant::now();
    session.set_orientation(Orientation::Portrait, &call(5000)).unwrap();
    assert_eq!(seen_frames.load(Ordering::SeqCst), 4, "set_orientation waited for post-turn layout frames");
    assert!(started.elapsed() >= Duration::from_millis(100), "set_orientation waited for quiet time: {:?}", started.elapsed());
    assert_eq!(engine.changes(), ["rotate 270"], "a landscape-natural display rotates to 270 degrees for portrait");

    engine.asked.lock().unwrap().clear();
    session.set_orientation(Orientation::Portrait, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["rotate 270"]);
    let reads = engine.asked.lock().unwrap().iter().filter(|command| *command == "layers").count();
    assert_eq!(reads, 2, "only check the display before and after the command, without polling for settle");
}

#[test]
fn a_turn_is_bounded_on_a_drawing_screen_and_works_without_windows() {
    let mut rotated = false;
    let mut frame = 0u64;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "rotate 90" => {
            rotated = true;
            ok("ok\n")
        }
        "rotate 0" => {
            rotated = false;
            ok("ok\n")
        }
        "dump-views" => {
            let mut dump: Value = serde_json::from_slice(payload(COMPOSE)).unwrap();
            let display = if rotated {
                json!({ "width": 2400, "height": 1080, "densityDpi": 420, "rotation": 90 })
            } else {
                json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 })
            };
            dump["display"] = display.clone();
            dump["windows"][0]["appDisplay"] = display;
            ok(dump.to_string())
        }
        "screenshot" => ok(picture(if frame.is_multiple_of(2) { 0 } else { 255 })),
        "layers" => {
            frame += 1;
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame } } }).to_string())
        }
        _ => SECURE_IME.to_vec(),
    });
    let mut session = engine.session();
    let started = Instant::now();
    session.set_orientation(Orientation::LandscapeLeft, &call(60_000)).unwrap();
    assert!(started.elapsed() >= Duration::from_millis(900) && started.elapsed() < Duration::from_secs(10), "bounded settle: {:?}", started.elapsed());
    assert_eq!(engine.changes(), ["rotate 90"]);

    // When the outer call has less than 1 s left, its timeout is returned as delivered.
    let short = session.set_orientation(Orientation::Portrait, &call(200)).unwrap_err();
    assert_eq!((short.code, short.delivered), (DriverErrorCode::Timeout, true));

    // A running engine with no windows does not hang waiting for a window that never existed.
    let mut empty_rotated = false;
    let empty = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "rotate 90" => {
            empty_rotated = true;
            ok("ok\n")
        }
        "dump-views" => {
            let display = if empty_rotated {
                json!({ "width": 2400, "height": 1080, "densityDpi": 420, "rotation": 90 })
            } else {
                json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 })
            };
            ok(json!({ "display": display, "windows": [] }).to_string())
        }
        "layers" => LAYERS.to_vec(),
        _ => ok("ok\n"),
    });
    empty.session().set_orientation(Orientation::LandscapeLeft, &call(5000)).unwrap();
    assert_eq!(empty.changes(), ["rotate 90"]);
}

/// This driver's server in an app: it takes one connection, and answers each operation and its arguments with what `answer`
/// says of them.
fn serve(socket: &Path, mut answer: impl FnMut(u8, &[u8]) -> Vec<u8> + Send + 'static) {
    serve_or_refuse(socket, move |operation, arguments| (0, answer(operation, arguments)));
}

/// As `serve`, with the status of each answer: zero, or that of a refusal.
fn serve_or_refuse(socket: &Path, mut answer: impl FnMut(u8, &[u8]) -> (u8, Vec<u8>) + Send + 'static) {
    let listener = UnixListener::bind(socket).unwrap();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut head = [0; 9];
        while stream.read_exact(&mut head).is_ok() {
            let length = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
            let mut arguments = vec![0; length - 5];
            if stream.read_exact(&mut arguments).is_err() {
                break;
            }
            let (status, answer) = answer(head[8], &arguments);
            let reply = [&(answer.len() as u32 + 6).to_be_bytes()[..], &head[4..8], &[status, 0], &answer].concat();
            if stream.write_all(&reply).is_err() {
                break;
            }
        }
    });
}

fn filled(wire: Wire, text: Option<&str>) -> Wire {
    const NULL: u16 = 0xffff;
    match text {
        Some(text) => wire.text(text),
        None => wire.short(NULL),
    }
}

/// A node as the server writes one: its class, resource id, text, and hint.
fn wire_node(wire: Wire, bits: u32, view: i32, bounds: [i32; 4], [class, id, text, hint]: [Option<&str>; 4], children: u16) -> Wire {
    let wire = bounds.into_iter().fold(wire.int(bits as i32).int(view), Wire::int).short(0);
    [class, Some("dev.app"), id, text, None, hint].into_iter().fold(wire, filled).short(children)
}

const FIELD: u32 = bits::VISIBLE | bits::ENABLED | bits::EDITABLE;

/// What the server answers: to a focus the view of the field that got it, and nothing to the rest.
fn answer_to(operation: u8, focused: i32) -> Vec<u8> {
    if operation == Operation::Focus as u8 { focused.to_be_bytes().to_vec() } else { Vec::new() }
}

/// The start of a screen with one window, as the server writes it, up to the root that has `children`.
fn one_window(title: &str, children: u16) -> Wire {
    let whole = [0, 0, 1080, 2400];
    let wire =
        whole.into_iter().fold(Wire::default().int(1080).int(2400).int(420).int(0).int(0).int(-1).int(-1).short(1).int(1).byte(1).byte(1).int(0), Wire::int);
    let wire = whole.into_iter().fold(wire, Wire::int).text(title).byte(1);
    wire_node(wire, bits::VISIBLE | bits::ENABLED, 1, whole, [Some("android.widget.FrameLayout"), None, None, None], children)
}

/// The screen of a React Native app as accessibility has it, with what the views alone do not say: the `testID` of each
/// node, which field is a password, that a field shows its hint, and that a row is below the display. `title` names the window.
fn accessible_screen(title: &str) -> Vec<u8> {
    let wire = one_window(title, 4);
    let field = Some("android.widget.EditText");
    let wire = wire_node(wire, FIELD | bits::HINT_SHOWING | bits::FOCUSED, 2, [0, 0, 1080, 100], [field, Some("email-input"), Some("Email"), Some("Email")], 0);
    let wire = wire_node(wire, FIELD | bits::PASSWORD, 3, [0, 100, 1080, 200], [field, Some("password-input"), Some("•••••"), None], 0);
    let wire = wire_node(wire, FIELD, 4, [0, 200, 1080, 300], [field, Some("name-input"), Some("Ada"), None], 0);
    wire_node(wire, bits::ENABLED | bits::CLICKABLE, 5, [0, 2500, 1080, 2400], [Some("android.view.ViewGroup"), Some("login-button"), None, None], 0).0
}

#[test]
fn an_app_this_driver_started_is_read_through_its_server_in_it() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let mut session = engine.session();
    let ids = |screen: &RawSnapshot| screen.nodes.iter().filter_map(|node| node.identifier.clone()).collect::<Vec<_>>();
    let named = ["dev.e2e.benchmark:id/action_bar_root", "android:id/content"];
    assert_eq!(ids(&session.snapshot(&WHOLE, &call(5000)).unwrap()), named, "the views of React Native have no `testID`");

    let socket = engine.home.create("demo").server_socket();
    assert!(Server::connect(&socket, &call(5000)).unwrap().is_none(), "nothing listens yet");
    serve(&socket, |operation, _| if operation == Operation::Tree as u8 { accessible_screen("dev.app/dev.app.Main") } else { Vec::new() });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    engine.asked.lock().unwrap().clear();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    let node = |id: &str| screen.nodes.iter().find(|node| node.identifier.as_deref() == Some(id)).unwrap_or_else(|| panic!("{id} in {:?}", ids(&screen)));
    assert_eq!(screen.app_bundle_id.as_deref(), Some("dev.app"));
    assert_eq!(ids(&screen), ["email-input", "password-input", "name-input"], "a button below the display is not on the screen");
    assert_eq!((node("email-input").hint_showing, node("email-input").focused), (true, true));
    assert_eq!((node("password-input").secure, node("password-input").value.as_deref()), (true, None));
    assert_eq!((node("name-input").secure, texts(&screen).contains("Ada")), (false, true), "a field that is no password shows its text at once");
    assert_eq!(*engine.asked.lock().unwrap(), ["layers"], "the views are not asked for, nor the keyboard");
}

#[test]
fn wait_until_filled_waits_for_app_content_beyond_wrapper_views() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = reads.clone();
    serve(&socket, move |operation, _| {
        if operation != Operation::Tree as u8 {
            return Vec::new();
        }
        let n = count.fetch_add(1, Ordering::SeqCst) + 1;
        if n < 3 {
            // Only Android / AppCompat wrapper views are present before React Native mounts.
            let wire = one_window("dev.app/dev.app.Main", 2);
            let wire = wire_node(
                wire,
                bits::VISIBLE | bits::ENABLED,
                2,
                [0, 0, 1080, 2400],
                [Some("android.widget.LinearLayout"), Some("dev.app:id/action_bar_root"), None, None],
                0,
            );
            wire_node(
                wire,
                bits::VISIBLE | bits::ENABLED,
                3,
                [0, 0, 1080, 2400],
                [Some("android.widget.FrameLayout"), Some("android:id/content"), None, None],
                0,
            )
            .0
        } else {
            accessible_screen("dev.app/dev.app.Main")
        }
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    session.wait_until_filled(&call(5000)).unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 3, "waited past empty wrapper trees until app content appeared");

    // Invisible nodes and non-application windows do not count as content; bare React Native testIDs do.
    let node_of = |bits: u32, id: Option<&str>, text: Option<&str>| crate::android::protocol::Node {
        bits,
        resource_id: id.map(str::to_owned),
        text: text.map(str::to_owned),
        ..Default::default()
    };
    let tree_of = |kind: u8, nodes: Vec<crate::android::protocol::Node>| crate::android::protocol::Tree {
        display: crate::android::protocol::Display { width: 1080, height: 2400, density_dpi: 420, rotation: 0, gesture_strip: 0 },
        quiet_ms: None,
        unseen_ms: None,
        windows: vec![crate::android::protocol::Window {
            id: 1,
            kind,
            active: true,
            layer: 0,
            bounds: crate::android::protocol::Bounds { left: 0, top: 0, right: 1080, bottom: 2400 },
            touchable: crate::android::protocol::Bounds { left: 0, top: 0, right: 1080, bottom: 2400 },
            title: None,
            nodes,
        }],
    };
    assert!(!super::tree::has_content(&tree_of(1, vec![node_of(bits::ENABLED, Some("hero"), Some("Hi"))])), "invisible nodes ignored");
    assert!(!super::tree::has_content(&tree_of(3, vec![node_of(bits::VISIBLE | bits::CLICKABLE, Some("ok"), Some("Hi"))])), "system windows ignored");
    assert!(!super::tree::has_content(&tree_of(1, vec![node_of(bits::VISIBLE, Some("android:id/content"), None)])), "Android wrappers ignored");
    assert!(super::tree::has_content(&tree_of(1, vec![node_of(bits::VISIBLE, Some("content"), None)])), "bare testID counts as content");

    assert_eq!(session.wait_until_filled(&call(0)).unwrap_err().code, DriverErrorCode::Timeout);
    let token = CancelToken::default();
    token.cancel();
    assert_eq!(session.wait_until_filled(&Call::new("test", Duration::from_secs(5), token)).unwrap_err().code, DriverErrorCode::Cancelled);
    let silent = engine.home.create("silent").server_socket();
    let _listener = UnixListener::bind(&silent).unwrap();
    session.server = Some(Server::connect(&silent, &call(5000)).unwrap().unwrap());
    session.wait_until_filled(&call(5000)).unwrap();
    let gone = engine.home.create("gone").server_socket();
    let listener = UnixListener::bind(&gone).unwrap();
    let closer = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut head = [0; 9];
        stream.read_exact(&mut head).unwrap();
        head[8]
    });
    session.server = Some(Server::connect(&gone, &call(5000)).unwrap().unwrap());
    assert_eq!(session.wait_until_filled(&call(5000)).unwrap_err().code, DriverErrorCode::AppNotOpen);
    assert_eq!(closer.join().unwrap(), Operation::Tree as u8);
}

#[test]
fn an_answer_that_comes_after_its_call_gave_up_is_not_taken_for_the_next() {
    let engine = FakeEngine::replying(|_| ok("ok\n"));
    let socket = engine.home.create("demo").server_socket();
    let mut asked = 0;
    serve(&socket, move |_, _| {
        asked += 1;
        std::thread::sleep(Duration::from_millis(if asked == 1 { 300 } else { 0 }));
        accessible_screen(if asked == 1 { "late" } else { "next" })
    });
    let mut server = Server::connect(&socket, &call(5000)).unwrap().unwrap();
    assert_eq!(server.tree(&call(50)).unwrap_err().code, DriverErrorCode::Timeout);
    assert_eq!(server.tree(&call(5000)).unwrap().windows[0].title.as_deref(), Some("next"));
}

#[test]
fn snapshot_retries_transient_torn_server_trees_and_stops_on_stable_gaps() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();

    // Without the in-app server, a PARTIAL WebView in `dump-views` is permanent and must not be re-read.
    engine.asked.lock().unwrap().clear();
    let web = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(web.truncated);
    assert_eq!(engine.asked.lock().unwrap().iter().filter(|command| *command == "dump-views").count(), 1);

    let socket = engine.home.create("demo").server_socket();
    let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = reads.clone();
    let torn = |view: i32| {
        let wire = one_window("dev.app/dev.app.Main", 1);
        wire_node(
            wire,
            bits::VISIBLE | bits::ENABLED | bits::PARTIAL,
            view,
            [0, 0, 1080, 2400],
            [Some("android.widget.FrameLayout"), Some("list"), None, None],
            0,
        )
        .0
    };
    serve(&socket, move |operation, _| {
        if operation != Operation::Tree as u8 {
            return Vec::new();
        }
        match count.fetch_add(1, Ordering::SeqCst) {
            0 => torn(2),
            1 => accessible_screen("dev.app/dev.app.Main"),
            _ => torn(2),
        }
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    // First snapshot sees a transient PARTIAL node on read 1 and mends it on read 2, still hiding passwords.
    let clean = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(!clean.truncated, "{clean:?}");
    let password = clean.nodes.iter().find(|node| node.identifier.as_deref() == Some("password-input")).unwrap();
    assert_eq!((password.secure, password.label.as_deref(), password.value.as_deref()), (true, None, None));
    assert_eq!(reads.load(Ordering::SeqCst), 2);

    // Second snapshot sees the same non-window PARTIAL gap twice and stops after 2 reads rather than waiting TEARS.
    let persistent = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(persistent.truncated, "{persistent:?}");
    assert_eq!(reads.load(Ordering::SeqCst), 4);
}

#[test]
fn a_request_that_went_out_only_in_part_is_the_last_one_on_its_connection() {
    let home = Home::new();
    let socket = home.create("demo").server_socket();
    let listener = UnixListener::bind(&socket).unwrap();
    let mut server = Server::connect(&socket, &call(5000)).unwrap().unwrap();
    // An app that reads nothing, as one that hangs does: a socket holds far less than this text.
    let (mut app, _) = listener.accept().unwrap();
    let text = Arguments::default().text(&"a".repeat(4 << 20));
    let cut = server.attempt(Operation::SetText, &text, &call(100)).unwrap_err();
    assert_eq!((cut.code, cut.delivered), (DriverErrorCode::Timeout, false));
    let read = std::thread::spawn(move || {
        let mut got = Vec::new();
        app.read_to_end(&mut got).map(|_| got)
    });
    assert_eq!(server.tree(&call(500)).unwrap_err().code, DriverErrorCode::AppNotOpen);
    drop(server);
    let (got, whole) = (read.join().unwrap().unwrap(), protocol::request(1, Operation::SetText, &text));
    assert!(!got.is_empty() && got.len() < whole.len() && whole.starts_with(&got), "the app got {} bytes of {}", got.len(), whole.len());
}

#[test]
fn text_for_an_app_this_driver_started_goes_through_its_server_and_never_into_the_engines_log() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    serve(&socket, move |operation, arguments| {
        if operation == Operation::Tree as u8 {
            return accessible_screen("dev.app/dev.app.Main");
        }
        log.lock().unwrap().push((operation, arguments.to_vec()));
        answer_to(operation, 3)
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    let password = Point { x: 540.0, y: 150.0 };
    session.fill(&FillParams { point: password, target: None, text: "hunter2".into(), sensitive: true, key_delay_ms: None }, &call(5000)).unwrap();
    let operations: Vec<(u8, Vec<u8>)> = std::mem::take(&mut *sent.lock().unwrap());
    let [(focus, at), (set, secret)] = &operations[..] else { panic!("two requests, not {operations:?}") };
    assert_eq!([*focus, *set], [Operation::Focus as u8, Operation::SetText as u8]);
    assert_eq!(
        (&at[..8], at[12], &at[13..]),
        (&[540f32.to_be_bytes(), 150f32.to_be_bytes()].concat()[..], 1, &[0; 12][..]),
        "the secret is for the field at the point"
    );
    assert_eq!(secret.as_slice(), b"\x01hunter2");
    assert!(engine.changes().is_empty(), "the engine writes each of its commands to its log: {:?}", engine.changes());

    // The keyboard says that a password has the focus, and accessibility that the field is none.
    let asked = Instant::now();
    session.type_text(&TypeParams { text: "hunter2".into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    let waited = asked.elapsed();
    let keys: Vec<u8> = std::mem::take(&mut *sent.lock().unwrap()).into_iter().map(|(operation, _)| operation).collect();
    assert_eq!((keys, engine.changes().len()), (vec![Operation::Type as u8], 0), "a password that is typed gets its keys from the server");
    assert!(waited < FOCUS / 2, "the keys went out after {waited:?}, and the two say the same for as long as they are asked");

    let typed = session.type_text(&TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None }, &call(5000)).unwrap_err();
    assert_eq!((typed.code, sent.lock().unwrap().len()), (DriverErrorCode::UnsupportedCapability, 0), "a secret is for a field that is named");
    assert!(engine.changes().is_empty());
}

/// The server in the app reads the arguments of a focus one after the other, so what this side leaves out shifts all that follows.
#[test]
fn a_fill_asks_for_the_focus_in_the_order_the_server_reads() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => SECURE_IME.to_vec(),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    serve(&socket, move |operation, arguments| {
        if operation == Operation::Focus as u8 {
            log.lock().unwrap().push(arguments.to_vec());
        }
        if operation == Operation::Tree as u8 { accessible_screen("dev.app/dev.app.Main") } else { answer_to(operation, 3) }
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    let field = screen.nodes.iter().find(|node| node.identifier.as_deref() == Some("password-input")).unwrap();
    let target = NodeTarget {
        role: field.role.clone(),
        identifier: field.identifier.clone(),
        label: field.label.clone(),
        rect: field.rect,
        parent: None,
        secure: field.secure,
        bundle_id: Some("dev.app".into()),
        content: None,
        by_identifier: false,
    };
    let params = FillParams { point: field.rect.center(), target: Some(target), text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    session.fill(&params, &call(5000)).unwrap();

    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("android-server/java/dev/e2e/android/Core.java");
    let core = std::fs::read_to_string(core).unwrap();
    let (_, reads) = core.split_once("input.focus(").unwrap();
    let (reads, _) = reads.split_once("));").or_else(|| reads.split_once(");")).unwrap();
    let asked = asked.lock().unwrap();
    let [arguments] = &asked[..] else { panic!("one focus, not {asked:?}") };
    let mut rest = &arguments[..];
    let read = reads.split(", ").map(|read| {
        let size = match read {
            "in.readFloat()" | "in.readInt()" => 4,
            "in.readBoolean()" => 1,
            "text(in)" => rest.len(),
            _ => panic!("this test does not know {read}"),
        };
        let bytes = rest.split_off(..size).unwrap_or_else(|| panic!("the server reads past the end of {arguments:?}"));
        match read {
            "in.readFloat()" => f32::from_be_bytes(bytes.try_into().unwrap()).to_string(),
            "in.readInt()" => i32::from_be_bytes(bytes.try_into().unwrap()).to_string(),
            "in.readBoolean()" => (bytes != [0]).to_string(),
            _ => String::from_utf8(bytes.to_vec()).unwrap(),
        }
    });
    let timeout = FOCUS.as_millis().to_string();
    assert_eq!(read.collect::<Vec<_>>(), ["540", "150", &timeout, "true", "0", "0", "0", "dev.app"]);
}

#[test]
fn a_password_gets_nothing_over_the_clipboard() {
    const TEXT_REFUSED: u8 = 4;
    const UNSPELLABLE: u8 = 5;
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    // A password with the focus that takes keys alone, and a text with a character that no key types.
    serve_or_refuse(&socket, move |operation, _| {
        if operation == Operation::Tree as u8 {
            let names = [Some("android.widget.EditText"), None, None, None];
            return (0, wire_node(one_window("dev.app/dev.app.Main", 1), FIELD | bits::PASSWORD | bits::FOCUSED, 2, [0, 0, 1080, 100], names, 0).0);
        }
        log.lock().unwrap().push(operation);
        let refusals = [(Operation::SetText as u8, TEXT_REFUSED), (Operation::Type as u8, UNSPELLABLE)];
        (refusals.iter().find(|(refused, _)| *refused == operation).map_or(0, |(_, status)| *status), answer_to(operation, 2))
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    let pasted = |asked: &Mutex<Vec<u8>>| std::mem::take(&mut *asked.lock().unwrap()).iter().filter(|operation| **operation == Operation::Paste as u8).count();

    // Only who typed can fill instead.
    let refused = |failure: DriverFailure| (failure.code, failure.hint.is_some_and(|hint| hint.contains("fill the field")));
    let typed = session.type_text(&TypeParams { text: "hunter2\u{e9}".into(), sensitive: false, key_delay_ms: None }, &call(5000));
    assert_eq!((pasted(&asked), typed.map_err(refused)), (0, Err((DriverErrorCode::InvalidArgument, true))), "typed");
    let filled = session.fill(&fill(0, "hunter2\u{e9}", false), &call(5000));
    assert_eq!((pasted(&asked), filled.map_err(refused)), (0, Err((DriverErrorCode::InvalidArgument, false))), "filled");
    assert!(engine.changes().is_empty());
}

#[test]
fn typing_with_a_server_skips_readback_and_handles_empty_text() {
    let plain_ime = ok(json!({ "startInputs": 1, "editorInputType": "0x00000001", "imeRequestedVisible": true }).to_string());
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => plain_ime.clone(),
        command if command.starts_with("input text ") => ok("OK inputType=0x00000001\n"),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let trees = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = trees.clone();
    serve(&socket, move |operation, _| {
        if operation == Operation::Tree as u8 {
            counted.fetch_add(1, Ordering::SeqCst);
            accessible_screen("dev.app/dev.app.Main")
        } else {
            Vec::new()
        }
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    // Empty sensitive text is refused before returning early, matching AndroidSession.
    let secret = session.type_text(&TypeParams { text: String::new(), sensitive: true, key_delay_ms: None }, &call(5000)).unwrap_err();
    assert_eq!(secret.code, DriverErrorCode::UnsupportedCapability);

    // Empty plain text returns immediately without reading the tree or sending commands.
    session.type_text(&TypeParams { text: String::new(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    assert_eq!((trees.load(Ordering::SeqCst), engine.changes().len()), (0, 0));

    // Plain typing with a server sends `input text` and skips the 1 s post-type readback loop.
    session.type_text(&TypeParams { text: "na\u{ef}ve".into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input text \"na\u{ef}ve\""]);
    assert_eq!(trees.load(Ordering::SeqCst), 1, "only settled_focus reads the tree, no post-type readback");
}

/// How the first of two fields behaves, which refuses a text that is set and takes keys alone.
#[derive(Clone, Copy, Default)]
struct KeysOnly {
    /// What the keys that empty the field leave of `old`.
    left: &'static str,
    /// The focus goes to the second field once the first is empty.
    moves_on: bool,
    /// The second field has the focus until the fill gives it to the first.
    comes_from_next: bool,
    /// What the keyboard says from so many milliseconds after the fill asked for the focus: its starts, and the type it has.
    /// Accessibility says of no field that it is a password.
    keyboard: &'static [(u64, u64, u32)],
    /// A filter of the field drops what the keyboard hands it.
    drops_text: bool,
}

/// Fills that field. Answers with how the fill ended, what the engine was told, which is what it logs, and what the field shows.
fn fill_by_keys(text: &str, app: KeysOnly) -> (Result<(), (DriverErrorCode, String)>, Vec<String>, String) {
    const TEXT_REFUSED: u8 = 4;
    let state = Arc::new(Mutex::new(("old".to_owned(), !app.comes_from_next)));
    let typed = state.clone();
    let asked = Arc::new(Mutex::new(None::<Instant>));
    let focused_at = asked.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => {
            let since = asked.lock().unwrap().map_or(0, |at| at.elapsed().as_millis() as u64);
            let (_, starts, kind) = app.keyboard.iter().rfind(|(from, ..)| *from <= since).copied().unwrap_or((0, 1, PLAIN));
            ok(json!({ "startInputs": starts, "editorInputType": format!("0x{kind:x}"), "lastStartInput": "editor{fieldId=0xffffffff}" }).to_string())
        }
        _ => {
            if let Some(text) = command.strip_prefix("input text ").filter(|_| !app.drops_text) {
                typed.lock().unwrap().0 += &serde_json::from_str::<String>(text).unwrap();
            }
            ok("ok\n")
        }
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let shown = state.clone();
    serve_or_refuse(&socket, move |operation, arguments| {
        let mut state = shown.lock().unwrap();
        if operation == Operation::Tree as u8 {
            let field = Some("android.widget.EditText");
            let focus = |has: bool| if has { FIELD | bits::FOCUSED } else { FIELD };
            let wire = wire_node(one_window("dev.app/dev.app.Main", 2), focus(state.1), 2, [0, 0, 1080, 100], [field, None, Some(&state.0), None], 0);
            return (0, wire_node(wire, focus(!state.1), 3, [0, 100, 1080, 200], [field, None, Some("kept"), None], 0).0);
        }
        if operation == Operation::Focus as u8 {
            *focused_at.lock().unwrap() = Some(Instant::now());
            state.1 = true;
        }
        if operation == Operation::Key as u8 && arguments[..4] == keycode::DEL.to_be_bytes() {
            *state = (app.left.to_owned(), !(app.moves_on && app.left.is_empty()));
        }
        if operation == Operation::Type as u8 {
            state.0 += std::str::from_utf8(&arguments[4..]).unwrap();
        }
        (if operation == Operation::SetText as u8 { TEXT_REFUSED } else { 0 }, answer_to(operation, 2))
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    let done = session.fill(&fill(0, text, false), &call(5000)).map_err(|failure| (failure.code, failure.message));
    let shows = state.lock().unwrap().0.clone();
    (done, engine.changes(), shows)
}

#[test]
fn a_field_that_takes_only_keys_gets_its_text_while_it_has_the_focus_and_is_cleared_only_when_it_shows_empty() {
    assert_eq!(fill_by_keys("new", KeysOnly::default()), (Ok(()), vec!["input text \"new\"".to_owned()], "new".to_owned()));
    let (moved, typed, _) = fill_by_keys("new", KeysOnly { moves_on: true, ..KeysOnly::default() });
    assert!(matches!(&moved, Err((DriverErrorCode::ElementNotActionable, why)) if why.contains("lost the focus")), "{moved:?}");
    assert_eq!(typed, Vec::<String>::new(), "the next field gets nothing of a text that is not its own");
    assert_eq!(fill_by_keys("", KeysOnly::default()), (Ok(()), Vec::new(), String::new()));
    for text in ["", "new"] {
        let (kept, typed, _) = fill_by_keys(text, KeysOnly { left: "old", ..KeysOnly::default() });
        assert!(matches!(&kept, Err((DriverErrorCode::ElementNotActionable, why)) if why.contains("did not keep")), "{kept:?}");
        assert_eq!(typed, Vec::<String>::new(), "nothing is typed after a text that is still there");
    }
}

#[test]
fn a_password_that_the_keyboard_alone_knows_gets_its_keys_from_the_server_and_none_from_the_engine() {
    let (done, logged, shows) = fill_by_keys("hunter2", KeysOnly { keyboard: &[(0, 1, SECRET)], ..KeysOnly::default() });
    assert_eq!(logged.len(), 0, "the engine writes each of its commands to its log, and it got {}", logged.len());
    assert_eq!((done, shows.as_str()), (Ok(()), "hunter2"));
}

#[test]
fn a_fill_that_a_field_refused_reaches_no_log_until_the_keyboard_is_known_to_speak_of_that_field() {
    for (what, comes_from_next, keyboard) in [
        ("no type, then a password", true, &[(0, 1, 0), (60, 2, SECRET)][..]),
        ("no type, then a password, in a field that had the focus", false, &[(0, 1, 0), (60, 2, SECRET)]),
        ("the type of the last field, then a password", true, &[(0, 1, PLAIN), (60, 2, SECRET)]),
        ("the type of the last field for long, then a password", true, &[(0, 1, PLAIN), (400, 2, SECRET)]),
        ("a plain type for some frames, then a password", true, &[(0, 1, PLAIN), (20, 2, PLAIN), (60, 3, SECRET)]),
        ("no type at all", true, &[(0, 1, 0)]),
        ("the type of the last field for good", true, &[(0, 1, PLAIN)]),
    ] {
        let (done, logged, shows) = fill_by_keys("hunter2", KeysOnly { comes_from_next, keyboard, ..KeysOnly::default() });
        assert_eq!((logged.len(), done, shows.as_str()), (0, Ok(()), "hunter2"), "{what}");
    }
    // A field that turns out plain gets its text from the keyboard, which is where React Native hears it.
    let after_password = KeysOnly { comes_from_next: true, keyboard: &[(0, 1, SECRET), (60, 2, PLAIN)], ..KeysOnly::default() };
    assert_eq!(fill_by_keys("new", after_password), (Ok(()), vec!["input text \"new\"".to_owned()], "new".to_owned()));
}

#[test]
fn keys_that_empty_a_field_in_part_end_a_clear_and_a_fill() {
    for text in ["", "new"] {
        let (cut, typed, shows) = fill_by_keys(text, KeysOnly { left: "ol", ..KeysOnly::default() });
        assert!(matches!(&cut, Err((DriverErrorCode::ElementNotActionable, _))), "a fill of {text:?} ended as {cut:?}, and the field shows {shows:?}");
        assert_eq!(typed, Vec::<String>::new(), "nothing is typed after what is left");
    }
}

#[test]
fn keys_that_a_field_drops_are_no_fill() {
    let (dropped, _, shows) = fill_by_keys("new", KeysOnly { drops_text: true, ..KeysOnly::default() });
    assert!(matches!(&dropped, Err((DriverErrorCode::ElementNotActionable, why)) if why.contains("did not keep")), "ended as {dropped:?}, and shows {shows:?}");
}

#[test]
fn fill_in_app_tracks_the_focused_view_id_and_allows_masked_empty_with_key_delay() {
    // View 2 (earlier) and view 6 (later) both stay marked focused; Focus returns view 4 (a currency field showing "$0.00" when cleared).
    let view4 = Arc::new(Mutex::new("$12.00".to_owned()));
    let digits = Arc::new(Mutex::new(String::new()));
    let clear_mode = Arc::new(Mutex::new(Option::<&'static str>::None));
    let drop_keys = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let blur_v4_on_type = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let v4_focused = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (typed_digits, typed_shown, dropping, blur_on_type, v4_foc_type) =
        (digits.clone(), view4.clone(), drop_keys.clone(), blur_v4_on_type.clone(), v4_focused.clone());
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => ok(json!({ "startInputs": 2, "editorInputType": "0x1", "imeRequestedVisible": true }).to_string()),
        command if command.starts_with("input text ") => {
            let mode = dropping.load(Ordering::SeqCst);
            let mut acc = typed_digits.lock().unwrap();
            let keep = mode == 0 || (mode == 2 && acc.is_empty());
            if keep {
                let piece: String = serde_json::from_str(&command["input text ".len()..]).unwrap();
                acc.push_str(&piece);
                let cents: u64 = acc.parse().unwrap_or(0);
                *typed_shown.lock().unwrap() = format!("${}.{:02}", cents / 100, cents % 100);
            }
            drop(acc);
            if blur_on_type.load(Ordering::SeqCst) {
                v4_foc_type.store(false, Ordering::SeqCst);
            }
            ok("ok\n")
        }
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let (shown, set_digits, mode, v4_foc_tree) = (view4.clone(), digits.clone(), clear_mode.clone(), v4_focused.clone());
    serve(&socket, move |operation, arguments| match operation {
        op if op == Operation::Tree as u8 => {
            let wire = one_window("dev.app/dev.app.Main", 3);
            let field = Some("android.widget.EditText");
            let v4_bits = if v4_foc_tree.load(Ordering::SeqCst) { FIELD | bits::FOCUSED } else { FIELD };
            let wire = wire_node(wire, FIELD | bits::FOCUSED, 2, [0, 0, 1080, 100], [field, Some("other"), Some("unchanged"), None], 0);
            let wire = wire_node(wire, v4_bits, 4, [0, 200, 1080, 300], [field, Some("amount"), Some(&shown.lock().unwrap()), None], 0);
            wire_node(wire, FIELD | bits::FOCUSED, 6, [0, 400, 1080, 500], [field, Some("later"), Some("stays"), None], 0).0
        }
        op if op == Operation::Focus as u8 => answer_to(operation, 4),
        op if op == Operation::SetText as u8 => {
            let text = std::str::from_utf8(&arguments[1..]).unwrap();
            set_digits.lock().unwrap().clear();
            match *mode.lock().unwrap() {
                Some("ignore") => {}
                Some("partial") => *shown.lock().unwrap() = "o".to_owned(),
                Some("zero") => *shown.lock().unwrap() = "0".to_owned(),
                _ => {
                    let mut current = shown.lock().unwrap();
                    *current = if text.is_empty() { if current.starts_with("R$") { "R$0,00".to_owned() } else { "$0.00".to_owned() } } else { text.to_owned() };
                }
            }
            Vec::new()
        }
        _ => Vec::new(),
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    // Instant fill confirms against view 4 (returned by Focus), not view 2 (first focused in tree order).
    session.fill(&fill(0, "99", false), &call(5000)).unwrap();
    assert_eq!(*view4.lock().unwrap(), "99");

    // Key-delayed fill works both from "$12.00" and when the currency field already shows "$0.00".
    let mut delayed = fill(0, "42", false);
    delayed.key_delay_ms = Some(1);
    for initial in ["$12.00", "$0.00", "R$0,00"] {
        *view4.lock().unwrap() = initial.to_owned();
        session.fill(&delayed, &call(5000)).unwrap();
        assert_eq!(*view4.lock().unwrap(), "$0.42", "initial {initial}");
    }

    // If view 4 loses focus after the first character while later view 6 stays focused, delayed typing stops before character 2.
    engine.asked.lock().unwrap().clear();
    *view4.lock().unwrap() = "$12.00".to_owned();
    blur_v4_on_type.store(true, Ordering::SeqCst);
    let lost = session.fill(&delayed, &call(5000)).unwrap_err();
    assert_eq!(lost.code, DriverErrorCode::ElementNotActionable);
    assert!(lost.message.contains("lost the focus"), "{lost:?}");
    assert_eq!(engine.changes(), ["input text \"4\""]);
    blur_v4_on_type.store(false, Ordering::SeqCst);
    v4_focused.store(true, Ordering::SeqCst);

    // Dropping all keys ("$0.00") or only the second key ("$0.04" for "42") must both fail confirmation.
    for drop_mode in [1, 2] {
        *view4.lock().unwrap() = "$12.00".to_owned();
        drop_keys.store(drop_mode, Ordering::SeqCst);
        assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable, "drop_mode={drop_mode}");
    }
    drop_keys.store(0, Ordering::SeqCst);

    // Partial clears ("old" -> "o") and ignored clears ("old" -> "old", plain "0" -> "0") fail with keyDelayMs.
    *view4.lock().unwrap() = "old".to_owned();
    *clear_mode.lock().unwrap() = Some("partial");
    assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    *clear_mode.lock().unwrap() = Some("ignore");
    let mut empty_delayed = fill(0, "", false);
    empty_delayed.key_delay_ms = Some(1);
    assert_eq!(session.fill(&empty_delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    *view4.lock().unwrap() = "0".to_owned();
    assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    *view4.lock().unwrap() = "A0".to_owned();
    assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    // A field that restores plain "0" on clear ("5" -> "0") must also be rejected instead of typing "420".
    *view4.lock().unwrap() = "5".to_owned();
    *clear_mode.lock().unwrap() = Some("zero");
    assert_eq!(session.fill(&delayed, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    // Redundant leading zeros ("0042") still pass on a cents formatter ("$0.42").
    *clear_mode.lock().unwrap() = None;
    *view4.lock().unwrap() = "$0.00".to_owned();
    let mut leading_zeros = fill(0, "0042", false);
    leading_zeros.key_delay_ms = Some(1);
    session.fill(&leading_zeros, &call(5000)).unwrap();
    assert_eq!(*view4.lock().unwrap(), "$0.42");
}

/// A field of the app that `form` runs.
#[derive(Clone)]
struct FormField {
    text: String,
    kind: u32,
    /// What it takes at most.
    most: usize,
    /// The end of the text that a tap selects.
    selected: String,
    /// The command that makes the app give the focus to the next field: `delete`, `text`, or the name of a key.
    moves_on: &'static str,
    /// The type the app gives it once it is emptied.
    kind_once_empty: Option<u32>,
}

fn field(text: &str, kind: u32) -> FormField {
    FormField { text: text.into(), kind, most: 100, selected: String::new(), moves_on: "", kind_once_empty: None }
}

const PLAIN: u32 = 0x1;
const SECRET: u32 = 0x81;

/// How long the keyboard's side of a focus that the app moved stays behind.
const LAGS: Duration = Duration::from_millis(30);

/// A Compose app with a column of fields, each 100 pixels high.
fn form(mut fields: Vec<FormField>) -> FakeEngine {
    let (mut focus, mut starts, mut frame) = (None::<usize>, 1, 1);
    let mut moved = None::<Instant>;
    FakeEngine::replying(move |command| {
        let words: Vec<&str> = command.splitn(3, ' ').collect();
        match words[..] {
            ["ping"] => return ok("pong\n"),
            ["layers"] => return ok(json!({ "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": frame } }] } }).to_string()),
            ["input", "ime"] => {
                let lags = usize::from(moved.is_some_and(|at| at.elapsed() < LAGS));
                let kind = focus.map_or(0, |at| fields[at - lags].kind);
                let starts = starts - lags;
                let start = format!("reason=START_INPUT editor{{inputType=0x{kind:x} fieldId=0xffffffff package=dev.form}} connection=true");
                return ok(json!({ "startInputs": starts, "lastStartInput": start, "editorInputType": format!("0x{kind:x}") }).to_string());
            }
            ["dump-views"] => {
                let display = json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 });
                let rows: Vec<Value> = fields
                    .iter()
                    .enumerate()
                    .map(|(at, field)| {
                        json!({ "class": "android.widget.EditText", "virtualId": at + 1, "id": format!("field{at}"), "shown": true, "enabled": true, "clickable": true,
                            "selection": [0, 0], "text": field.text, "focused": focus == Some(at), "bounds": [0, at * 100, 1080, at * 100 + 100] })
                    })
                    .collect();
                let root = json!({ "class": "android.widget.FrameLayout", "shown": true, "enabled": true, "bounds": [0, 0, 1080, 2400], "children": rows });
                let window = json!({ "name": "ViewRootImpl@1", "title": "dev.form/dev.form.Main", "type": 1, "frame": [0, 0, 1080, 2400], "focused": true, "appDisplay": display, "root": root });
                return ok(json!({ "display": display, "windows": [window] }).to_string());
            }
            _ => {}
        }
        frame += 1;
        let was = focus;
        let answer = match (words[1], focus) {
            ("tap", _) => {
                let row = words[2].split(' ').next_back().unwrap().parse::<usize>().unwrap() / 100;
                if row < fields.len() && focus != Some(row) {
                    (focus, starts, moved) = (Some(row), starts + 1, None);
                }
                ok("ok\n")
            }
            ("delete", Some(at)) => {
                fields[at].text = fields[at].selected.clone();
                fields[at].kind = fields[at].kind_once_empty.unwrap_or(fields[at].kind);
                ok("ok\n")
            }
            ("key", Some(at)) => {
                if words[2] == "DEL" {
                    fields[at].text.clear();
                }
                ok("ok\n")
            }
            ("text", Some(at)) => {
                let typed: String = serde_json::from_str(words[2]).unwrap();
                let field = &mut fields[at];
                field.text = field.text.chars().chain(typed.chars()).take(field.most).collect();
                ok(format!("text={typed:?} connection=RecordingInputConnection inputType=0x{:x}\n", field.kind))
            }
            _ => ok("FAILED\n"),
        };
        if let Some(at) = was.filter(|at| [words[1], words[2]].contains(&fields[*at].moves_on)) {
            (focus, starts, moved) = (Some(at + 1), starts + 1, Some(Instant::now()));
        }
        answer
    })
}

fn fill(row: usize, text: &str, sensitive: bool) -> FillParams {
    FillParams { point: Point { x: 500.0, y: row as f64 * 100.0 + 50.0 }, target: None, text: text.into(), sensitive, key_delay_ms: None }
}

#[test]
fn a_fill_replaces_the_text_of_the_field_under_the_point() {
    let engine = form(vec![field("", PLAIN), field("old", PLAIN)]);
    let mut session = engine.session();
    session.fill(&fill(1, "a \"b\"\u{1f44b}", false), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 150", "input delete 1000000 1000000", "input text \"a \\\"b\\\"\u{1f44b}\""]);
}

#[test]
fn a_fill_removes_the_word_a_tap_selected() {
    let engine = form(vec![FormField { selected: "12".into(), ..field("Ada 12", PLAIN) }]);
    engine.session().fill(&fill(0, "Eve", false), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 50", "input delete 1000000 1000000", "input key DEL", "input text \"Eve\""]);
}

#[test]
fn a_fill_whose_field_loses_the_focus_once_it_is_emptied_leaves_the_next_one_alone() {
    let engine = form(vec![FormField { moves_on: "delete", ..field("old", PLAIN) }, field("kept", PLAIN)]);
    let failure = engine.session().fill(&fill(0, "new", false), &call(10_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert_eq!(engine.changes(), ["input tap 500 50", "input delete 1000000 1000000"]);
}

#[test]
fn a_fill_whose_field_turns_into_a_password_or_takes_no_text_once_it_is_emptied_types_nothing() {
    for (kind, code) in [(SECRET, DriverErrorCode::UnsupportedCapability), (0, DriverErrorCode::ElementNotActionable)] {
        let engine = form(vec![FormField { kind_once_empty: Some(kind), ..field("old", PLAIN) }]);
        let failure = engine.session().fill(&fill(0, "hunter2", false), &call(10_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (code, true));
        assert_eq!(engine.changes(), ["input tap 500 50", "input delete 1000000 1000000"], "a type of {kind:#x}");
    }
}

#[test]
fn the_rest_of_a_fill_stays_out_of_the_field_that_the_focus_moved_on_to() {
    for (next, text, key_delay_ms, moves_on, sent) in [
        (SECRET, "a\nbc", None, "ENTER", &["input text \"a\"", "input key ENTER"][..]),
        (PLAIN, "a\nbc", None, "ENTER", &["input text \"a\"", "input key ENTER"]),
        (SECRET, "abc", Some(1), "text", &["input text \"a\""]),
    ] {
        let engine = form(vec![FormField { moves_on, ..field("", PLAIN) }, field("", next)]);
        let failure = engine.session().fill(&FillParams { key_delay_ms, ..fill(0, text, false) }, &call(10_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true), "{text:?}");
        assert_eq!(engine.changes()[1..], *sent);
    }
}

#[test]
fn typing_follows_the_focus_to_the_next_field_unless_that_is_a_password() {
    let typed = |text: &str, key_delay_ms| TypeParams { text: text.into(), sensitive: false, key_delay_ms };
    let onto = |next, moves_on| {
        let engine = form(vec![FormField { moves_on, ..field("", PLAIN) }, field("", next)]);
        let mut session = engine.session();
        session.tap(&TapParams { point: fill(0, "", false).point, target: None }, &call(10_000)).unwrap();
        (engine, session)
    };
    for (params, moves_on, sent) in
        [(typed("a\nbc", None), "ENTER", &["input text \"a\"", "input key ENTER"][..]), (typed("abc", Some(1)), "text", &["input text \"a\""])]
    {
        let (engine, mut session) = onto(SECRET, moves_on);
        let failure = session.type_text(&params, &call(10_000)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::UnsupportedCapability, true));
        assert_eq!(engine.changes()[1..], *sent);
    }
    let (engine, mut session) = onto(PLAIN, "ENTER");
    session.type_text(&typed("a\nbc", None), &call(10_000)).unwrap();
    assert_eq!(engine.changes()[1..], ["input text \"a\"", "input key ENTER", "input text \"bc\""]);
}

#[test]
fn typing_waits_until_the_keyboard_knows_the_field_that_just_got_the_focus() {
    for (next, sent) in [(SECRET, false), (PLAIN, true)] {
        let engine = form(vec![FormField { moves_on: "ENTER", ..field("", PLAIN) }, field("", next)]);
        let mut session = engine.session();
        session.fill(&fill(0, "ada", false), &call(10_000)).unwrap();
        // The keyboard still has the type of the first field when this returns.
        session.press_key(&PressKeyParams { key: Key::Enter }, &call(10_000)).unwrap();
        let typed = session.type_text(&TypeParams { text: "hunter2".into(), sensitive: false, key_delay_ms: None }, &call(10_000));
        assert_eq!(typed.map_err(|failure| failure.code), if sent { Ok(()) } else { Err(DriverErrorCode::UnsupportedCapability) });
        assert_eq!(engine.changes().iter().any(|change| change.contains("hunter2")), sent);
    }
}

#[test]
fn a_fill_that_the_field_cuts_short_fails_and_repeats_no_text() {
    let engine = form(vec![FormField { most: 3, ..field("", PLAIN) }]);
    let failure = engine.session().fill(&fill(0, "hunter2", false), &call(10_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert!(!format!("{failure:?}").contains("hun"), "{failure:?}");
}

#[test]
fn a_fill_where_no_field_is_types_nothing() {
    let engine = form(vec![field("", PLAIN)]);
    let failure = engine.session().fill(&fill(9, "lost", false), &call(10_000)).unwrap_err();
    assert_eq!(failure.code, DriverErrorCode::ElementNotActionable);
    assert_eq!(engine.changes(), ["input tap 500 950"]);
}

#[test]
fn a_text_shows_only_once_its_field_is_known_to_be_no_password() {
    let engine = form(vec![field("ada", PLAIN), field("s3cret", SECRET), field("later", PLAIN)]);
    let mut session = engine.session();
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(["ada", "s3cret", "later"].iter().all(|text| !texts(&screen).contains(text)));

    session.fill(&fill(0, "grace", false), &call(10_000)).unwrap();
    let refused = session.fill(&fill(1, "hunter2", false), &call(10_000)).unwrap_err();
    assert_eq!(refused.code, DriverErrorCode::UnsupportedCapability);
    let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert!(texts(&screen).contains("grace") && !texts(&screen).contains("s3cret") && !texts(&screen).contains("later"));
}

#[test]
fn a_password_that_shows_only_with_the_focus_gets_no_text_and_can_be_cleared() {
    let engine = form(vec![field("s3cret", SECRET), field("ada", PLAIN)]);
    let mut session = engine.session();
    let typed = |text: &str| TypeParams { text: text.into(), sensitive: false, key_delay_ms: None };
    for failure in [session.fill(&fill(0, "hunter2", false), &call(10_000)).unwrap_err(), session.type_text(&typed("hunter2"), &call(10_000)).unwrap_err()] {
        assert_eq!(failure.code, DriverErrorCode::UnsupportedCapability);
        assert!(failure.message.contains("crash reports") && !format!("{failure:?}").contains("hunter2"), "{failure:?}");
    }
    assert_eq!(engine.changes(), ["input tap 500 50"]);
    session.fill(&fill(0, "", true), &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 500 50", "input tap 500 50", "input delete 1000000 1000000"]);
    session.fill(&fill(1, "grace", false), &call(10_000)).unwrap();
    session.type_text(&typed("!"), &call(10_000)).unwrap();
}

#[test]
fn no_app_gets_a_sensitive_text_and_one_the_session_did_not_start_outlives_it() {
    let engine = form(vec![field("", SECRET)]);
    let mut session = engine.session();
    let typed = TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    for own in [Some(started(&engine.home.0.join("cli")).0), None] {
        // One that is replaced ends unasked.
        session.engine = own;
        for failure in [session.fill(&fill(0, "hunter2", true), &call(5000)).unwrap_err(), session.type_text(&typed, &call(5000)).unwrap_err()] {
            assert_eq!((failure.code, failure.delivered), (DriverErrorCode::UnsupportedCapability, false));
            assert!(failure.message.contains("crash reports") && !format!("{failure:?}").contains("hunter2"), "{failure:?}");
        }
    }
    session.close(&call(5000)).unwrap();
    drop(session);
    assert!(engine.changes().is_empty());
}

#[test]
fn multi_tap_refuses_short_timeout_before_sending_any_tap() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => b"ERR no\n".to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let failure = session.multi_tap(&MultiTapParams { point: Point { x: 100.0, y: 100.0 }, count: 200, target: None }, &call(10_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert!(failure.hint.as_deref().is_some_and(|hint| hint.contains("raise the timeout")), "{failure:?}");
    assert!(engine.changes().is_empty(), "no partial taps went out: {:?}", engine.changes());
}

#[test]
fn backspace_requires_focus_or_requested_ime_while_enter_does_not() {
    let ime_reply = Arc::new(Mutex::new(ok(json!({ "startInputs": 0, "editorInputType": "0x0", "imeRequestedVisible": false }).to_string())));
    let current_ime = ime_reply.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => current_ime.lock().unwrap().clone(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let failure = session.press_key(&PressKeyParams { key: Key::Backspace }, &call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert!(engine.changes().is_empty(), "no DEL key went out without focus");

    session.press_key(&PressKeyParams { key: Key::Enter }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input key ENTER"]);

    // An editor with a non-zero inputType receives DEL.
    *ime_reply.lock().unwrap() = ok(json!({ "startInputs": 1, "editorInputType": "0x1", "imeRequestedVisible": true }).to_string());
    session.press_key(&PressKeyParams { key: Key::Backspace }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input key ENTER", "input key DEL"]);

    // A custom editor with inputType 0 that still requested the keyboard also receives DEL.
    *ime_reply.lock().unwrap() = ok(json!({ "startInputs": 1, "editorInputType": "0x0", "imeRequestedVisible": true }).to_string());
    session.press_key(&PressKeyParams { key: Key::Backspace }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input key ENTER", "input key DEL", "input key DEL"]);
}

#[test]
fn dismiss_keyboard_leaves_focus_alone_and_reports_no_open_app() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => ok(r#"{ "startInputs": 1, "editorInputType": "0x1", "imeRequestedVisible": true }"#),
        _ => ok("ok\n"),
    });
    engine.session().dismiss_keyboard(&call(5000)).unwrap();
    assert!(engine.changes().is_empty(), "dismiss_keyboard must not press TAB into another field: {:?}", engine.changes());

    let idle = FakeEngine::replying(|command| match command {
        "ping" => b"ERR no\n".to_vec(),
        "input ime" => b"ERR no app process in this instance\n".to_vec(),
        _ => ok("ok\n"),
    });
    let failure = idle.session().dismiss_keyboard(&call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::AppNotOpen, false));
}

#[test]
fn typing_continues_across_auto_advancing_code_boxes_and_protects_passwords() {
    let boxes = Arc::new(Mutex::new([String::new(), String::new(), String::new()]));
    let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let starts = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let box3_ime_secret = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let box3_node_secret = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let distribute_self = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let uppercase = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let advance = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let (b_eng, a_eng, s_eng, sec_ime, dist_eng, up_eng, adv_eng) =
        (boxes.clone(), active.clone(), starts.clone(), box3_ime_secret.clone(), distribute_self.clone(), uppercase.clone(), advance.clone());
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => {
            let idx = a_eng.load(Ordering::SeqCst);
            let kind = if idx == 2 && sec_ime.load(Ordering::SeqCst) { "0x81" } else { "0x2" };
            ok(json!({ "startInputs": s_eng.load(Ordering::SeqCst), "editorInputType": kind, "imeRequestedVisible": true }).to_string())
        }
        command if command.starts_with("input text ") => {
            let piece: String = serde_json::from_str(&command["input text ".len()..]).unwrap();
            let piece = if up_eng.load(Ordering::SeqCst) { piece.to_ascii_uppercase() } else { piece };
            let idx = a_eng.load(Ordering::SeqCst);
            if dist_eng.load(Ordering::SeqCst) && piece.len() >= 2 && idx == 0 {
                let mut vals = b_eng.lock().unwrap();
                for (i, ch) in piece.chars().take(3).enumerate() {
                    vals[i] = ch.to_string();
                }
                a_eng.store(piece.len().min(2), Ordering::SeqCst);
                s_eng.fetch_add(1, Ordering::SeqCst);
            } else if let Some(ch) = piece.chars().next() {
                b_eng.lock().unwrap()[idx].push(ch);
                if adv_eng.load(Ordering::SeqCst) && idx + 1 < 3 {
                    a_eng.store(idx + 1, Ordering::SeqCst);
                    s_eng.fetch_add(1, Ordering::SeqCst);
                }
            }
            ok("ok\n")
        }
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let server_typed = Arc::new(Mutex::new(Vec::<String>::new()));
    let (b_srv, a_srv, sec_node, typed_srv) = (boxes.clone(), active.clone(), box3_node_secret.clone(), server_typed.clone());
    serve(&socket, move |operation, arguments| match operation {
        op if op == Operation::Tree as u8 => {
            let vals = b_srv.lock().unwrap();
            let idx = a_srv.load(Ordering::SeqCst);
            let wire = one_window("dev.app/dev.app.Main", 3);
            let field = Some("android.widget.EditText");
            let b = |i: usize| FIELD | if idx == i { bits::FOCUSED } else { 0 } | if i == 2 && sec_node.load(Ordering::SeqCst) { bits::PASSWORD } else { 0 };
            let t = |i: usize| (!vals[i].is_empty()).then_some(vals[i].as_str());
            let wire = wire_node(wire, b(0), 2, [0, 0, 100, 100], [field, Some("otp-1"), t(0), None], 0);
            let wire = wire_node(wire, b(1), 3, [100, 0, 200, 100], [field, Some("otp-2"), t(1), None], 0);
            wire_node(wire, b(2), 4, [200, 0, 300, 100], [field, Some("otp-3"), t(2), None], 0).0
        }
        op if op == Operation::Type as u8 => {
            typed_srv.lock().unwrap().push(String::from_utf8(arguments[4..].to_vec()).unwrap());
            Vec::new()
        }
        _ => Vec::new(),
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    // 3 auto-advancing plain boxes receive "4", "2", "8".
    session.type_text(&TypeParams { text: "428".into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    assert_eq!(*boxes.lock().unwrap(), ["4", "2", "8"]);

    // Case-transforming boxes ("ab1" -> "A", "B", "1") continue normally.
    *boxes.lock().unwrap() = [String::new(), String::new(), String::new()];
    active.store(0, Ordering::SeqCst);
    uppercase.store(true, Ordering::SeqCst);
    session.type_text(&TypeParams { text: "ab1".into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    assert_eq!(*boxes.lock().unwrap(), ["A", "B", "1"]);
    uppercase.store(false, Ordering::SeqCst);

    // A paste-aware OTP widget that distributes the whole commit (full or shorter than the row, leaving focus on an empty box) is NOT double-typed.
    distribute_self.store(true, Ordering::SeqCst);
    for (code, expected) in [("428", ["4", "2", "8"]), ("42", ["4", "2", ""])] {
        *boxes.lock().unwrap() = [String::new(), String::new(), String::new()];
        active.store(0, Ordering::SeqCst);
        session.type_text(&TypeParams { text: code.into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
        assert_eq!(*boxes.lock().unwrap(), expected, "code={code}");
    }
    distribute_self.store(false, Ordering::SeqCst);

    // A single non-advancing maxLength=1 field returns promptly (NEXT_BOX = 300ms, well under 1s) without failing.
    *boxes.lock().unwrap() = [String::new(), String::new(), String::new()];
    active.store(0, Ordering::SeqCst);
    advance.store(false, Ordering::SeqCst);
    let started = Instant::now();
    session.type_text(&TypeParams { text: "999".into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
    assert!(started.elapsed() < Duration::from_secs(1), "single truncated field stalled {:?}", started.elapsed());
    assert_eq!(*boxes.lock().unwrap(), ["9", "", ""]);
    advance.store(true, Ordering::SeqCst);

    // Box 3 marked password via bits::PASSWORD alone OR via IME inputType alone stops continuation cleanly without logging to `input text`.
    for (ime_sec, node_sec, code, last) in [(true, false, "917", "7"), (false, true, "635", "5")] {
        *boxes.lock().unwrap() = [String::new(), String::new(), String::new()];
        active.store(0, Ordering::SeqCst);
        box3_ime_secret.store(ime_sec, Ordering::SeqCst);
        box3_node_secret.store(node_sec, Ordering::SeqCst);
        server_typed.lock().unwrap().clear();
        engine.asked.lock().unwrap().clear();
        session.type_text(&TypeParams { text: code.into(), sensitive: false, key_delay_ms: None }, &call(5000)).unwrap();
        assert!(server_typed.lock().unwrap().is_empty());
        assert!(!engine.changes().iter().any(|cmd| cmd == &format!("input text \"{last}\"")), "{:?}", engine.changes());
    }
}

fn ime(starts: u64, kind: u32) -> Ime {
    let answer = json!({ "startInputs": starts, "editorInputType": format!("0x{kind:x}"), "lastStartInput": "editor{fieldId=0xffffffff}" });
    Ime::read(answer.to_string().as_bytes(), &call(5000)).unwrap()
}

/// The captured screen, whose secure field has the focus and shows its text.
fn hidden(secrets: &Secrets) -> [Option<String>; 2] {
    let mut views = views_of(ALERT);
    secrets.hide(&mut views);
    ["secure", "oldSecure"].map(|id| named_node(&views, id).text.clone())
}

/// The same screen while the secure field does not have the focus.
fn unfocused() -> Views {
    let mut views = views_of(ALERT);
    let at = views.fields.iter().position(|field| field.key.as_ref().is_some_and(|(_, id)| *id == FieldId::Virtual(5))).unwrap();
    let (window, node) = (views.fields[at].window, views.fields[at].node);
    views.tree.windows[window].nodes[node].bits &= !bits::FOCUSED;
    views
}

#[test]
fn a_field_is_plain_once_the_keyboard_said_so_twice() {
    let started = Instant::now();
    let (soon, later) = (started + Duration::from_millis(20), started + Duration::from_millis(200));
    let mut secrets = Secrets::default();
    for (at, shown) in [(started, None), (soon, None), (later, Some("s3cret9".to_owned()))] {
        secrets.look(&views_of(ALERT), ime(7, PLAIN), at);
        assert_eq!(hidden(&secrets), [shown, None], "bullets are a password whatever the type");
    }
    // The app makes the field a secure one.
    secrets.look(&views_of(ALERT), ime(8, SECRET), later);
    assert_eq!(hidden(&secrets)[0], None);
    secrets.look(&unfocused(), ime(9, PLAIN), later);
    assert_eq!(hidden(&secrets)[0], None, "it stays hidden when the focus moves on at once");
}

#[test]
fn a_new_focus_is_not_judged_by_the_type_of_the_last_field() {
    let started = Instant::now();
    let mut secrets = Secrets::default();
    secrets.look(&unfocused(), ime(7, PLAIN), started);
    for later in [100, 300, 500] {
        secrets.look(&views_of(ALERT), ime(7, PLAIN), started + Duration::from_millis(later));
        assert_eq!(hidden(&secrets)[0], None, "the keyboard did not start anew since the field had no focus");
    }
}

#[test]
fn the_captured_keyboard_of_a_secure_field_keeps_it_hidden() {
    let started = Instant::now();
    let secure = Ime::read(payload(SECURE_IME), &call(5000)).unwrap();
    let mut secrets = Secrets::default();
    for later in [0, 200, 400] {
        secrets.look(&views_of(ALERT), secure, started + Duration::from_millis(later));
    }
    assert_eq!(hidden(&secrets), [None, None]);
}

#[test]
fn a_field_that_was_plain_is_judged_anew_after_a_screen_with_no_fields() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        _ => LAYERS.to_vec(),
    });
    let mut session = engine.session();
    let views = views_of(ALERT);
    session.secrets.learn(views.fields.iter().filter_map(|field| field.key.as_ref()).find(|(_, id)| *id == FieldId::Virtual(5)).unwrap(), PLAIN);
    assert_eq!(hidden(&session.secrets)[0].as_deref(), Some("s3cret9"));
    session.snapshot(&WHOLE, &call(5000)).unwrap();
    assert_eq!(hidden(&session.secrets)[0], None);
}

#[test]
fn only_layers_that_show_count_as_frames() {
    let layers = |frame: u64, hidden: bool, pending: u64| {
        let answer = json!({ "pending": pending, "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": 5 } }, { "id": 4, "hidden": hidden, "buffer": { "frame": frame } }] } });
        Frames::read(answer.to_string().as_bytes(), &call(5000)).unwrap()
    };
    assert_eq!(layers(9, false, 0).since(&layers(7, false, 0)), Some(2));
    assert_eq!(layers(9, true, 0), layers(7, true, 0));
    assert_eq!(layers(9, false, 0).since(&layers(9, true, 0)), None, "another layer came up");
    assert!(layers(9, false, 1).pending);
}

/// A screen of one gray, as the engine sends a picture.
fn picture(gray: u8) -> Vec<u8> {
    const SIDE: usize = 64;
    let mut image = Vec::new();
    let mut encoder = png::Encoder::new(&mut image, SIDE as u32, SIDE as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.write_header().unwrap().write_image_data(&[gray, gray, gray, 255].repeat(SIDE * SIDE)).unwrap();
    image
}

/// An app that draws a frame each time it is asked, and looks like `gray` says of the frame.
fn drawing(gray: impl Fn(u64) -> u8 + Send + 'static) -> FakeEngine {
    let mut frame = 0;
    FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "screenshot" => ok(picture(gray(frame))),
        _ => {
            frame += 1;
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame } } }).to_string())
        }
    })
}

#[test]
fn a_screen_that_never_stops_drawing_settles_once_it_looks_the_same() {
    let params = |timeout_ms| SettleParams { quiet_ms: 100, timeout_ms };
    let still = drawing(|_| 200).session().settle(&params(30_000), &call(60_000)).unwrap();
    assert!(still.settled);
    let moving = drawing(|frame| if frame % 2 == 0 { 0 } else { 255 }).session().settle(&params(1_000), &call(60_000)).unwrap();
    assert!(!moving.settled);
}

#[test]
fn frame_watcher_tracks_quiet_time_between_calls_and_stops_cleanly() {
    let frame = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let current = frame.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => ok(json!({ "root": { "id": 0, "buffer": { "frame": current.load(Ordering::SeqCst) } } }).to_string()),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    session.watcher = Some(super::session::FrameWatcher::start(session.control.clone(), session.frames.clone()));
    // Advance to frame 2 while no foreground call runs; wait for the background watcher to observe frame 2 and stay quiet for 100 ms.
    let before = engine.asked.lock().unwrap().iter().filter(|command| *command == "layers").count();
    frame.store(2, Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let polls = engine.asked.lock().unwrap().iter().filter(|command| *command == "layers").count();
        let quiet_long_enough = session
            .watcher
            .as_ref()
            .and_then(super::session::FrameWatcher::latest)
            .is_some_and(|(pending, since)| !pending && since.elapsed() >= Duration::from_millis(120));
        if polls >= before + 2 && quiet_long_enough {
            break;
        }
        assert!(Instant::now() < deadline, "frame watcher did not observe quiet frame 2");
        std::thread::sleep(Duration::from_millis(10));
    }
    // Make exactly one zero-timeout settle call: it only passes because the background watcher already tracked the quiet window.
    let settled = session.settle(&SettleParams { quiet_ms: 100, timeout_ms: 0 }, &call(5000)).unwrap();
    assert!(settled.settled, "expected single zero-timeout settle to succeed, got {settled:?}");
    session.watcher = None;
    let count_after_stop = engine.asked.lock().unwrap().len();
    std::thread::sleep(Duration::from_millis(60));
    assert_eq!(engine.asked.lock().unwrap().len(), count_after_stop, "stopped watcher sends no further polls");

    // Stopping a watcher connected to a frozen socket returns promptly without hanging.
    let home = Home::new();
    let instance = home.create("hung-watcher");
    let _listener = UnixListener::bind(instance.directory.join("control.sock")).unwrap();
    let mut watcher = super::session::FrameWatcher::start(instance.control(), None);
    std::thread::sleep(Duration::from_millis(30));
    let stopping = Instant::now();
    watcher.stop();
    assert!(stopping.elapsed() < Duration::from_secs(2), "watcher hung on stop: {:?}", stopping.elapsed());
}

#[test]
fn the_time_an_engine_takes_to_answer_is_no_quiet_time() {
    let mut frame = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        _ => {
            // The one that `settle` asks for first shows a new frame, and comes late.
            frame += 1;
            std::thread::sleep(Duration::from_millis(if frame == 2 { 200 } else { 0 }));
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame.min(2) } } }).to_string())
        }
    });
    let mut session = engine.session();
    let started = Instant::now();
    let settled = session.settle(&SettleParams { quiet_ms: 100, timeout_ms: 30_000 }, &call(60_000)).unwrap();
    assert!(settled.settled && started.elapsed() >= Duration::from_millis(300), "{:?}", started.elapsed());
}

#[test]
fn the_time_a_picture_takes_is_no_quiet_time() {
    let mut frame = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "screenshot" => {
            std::thread::sleep(Duration::from_millis(300));
            ok(picture(200))
        }
        _ => {
            frame += 1;
            ok(json!({ "root": { "id": 0, "buffer": { "frame": frame } } }).to_string())
        }
    });
    assert!(engine.session().settle(&SettleParams { quiet_ms: 250, timeout_ms: 30_000 }, &call(60_000)).unwrap().settled);
    let pictures = engine.asked.lock().unwrap().iter().filter(|command| *command == "screenshot").count();
    assert!(pictures > 2, "two pictures in a row say nothing of the time before the first was done");
}

#[test]
fn a_finger_that_cannot_finish_is_lifted_off() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => b"ERR no\n".to_vec(),
        command if command.starts_with("input move") => b"ERR lost\n".to_vec(),
        _ => ok("ok\n"),
    });
    let (from, to) = (Point { x: 10.0, y: 900.0 }, Point { x: 10.0, y: 100.0 });
    let failure = engine.session().swipe(&SwipeParams { from, to, duration_ms: 0 }, &call(5000)).unwrap_err();
    assert!(failure.delivered);
    assert_eq!(engine.changes(), ["input down 10 900", "input move 10 100", "input cancel 10 900"]);
}

#[test]
fn hover_goes_through_the_server_in_pixels_and_refuses_external_apps() {
    let empty_home = Home::new();
    let mut empty = ApksimSession::open(empty_home.create("idle"), AndroidCoordinates::Dp, &call(5000)).unwrap();
    let no_app = empty.hover(Point { x: 100.0, y: 200.0 }, &call(5000)).unwrap_err();
    assert_eq!((no_app.code, no_app.delivered), (DriverErrorCode::AppNotOpen, false));

    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = ApksimSession::open(engine.home.create("demo"), AndroidCoordinates::Dp, &call(5000)).unwrap();
    assert_eq!(session.hover(Point { x: 100.0, y: 200.0 }, &call(5000)).unwrap_err().code, DriverErrorCode::UnsupportedCapability);

    let socket = engine.home.create("demo").server_socket();
    let hovered = Arc::new(Mutex::new(Vec::new()));
    let logged = hovered.clone();
    serve(&socket, move |operation, arguments| {
        if operation == Operation::Hover as u8 {
            logged.lock().unwrap().push(arguments.to_vec());
        }
        Vec::new()
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    session.hover(Point { x: 100.0, y: 200.0 }, &call(5000)).unwrap();
    let logged = hovered.lock().unwrap();
    assert_eq!(logged.len(), 1);
    assert_eq!(logged[0], [262.5_f32.to_be_bytes(), 525.0_f32.to_be_bytes()].concat());
}

/// The engine numbers no view, so each node has the number of the root. A button lies over the middle of another, and
/// leaves a strip of it clear.
#[test]
fn a_tap_on_a_view_under_another_goes_to_the_part_of_it_that_is_clear() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "layers" => ok(json!({ "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": 1 } }] } }).to_string()),
        "dump-views" => {
            let display = json!({ "width": 1000, "height": 1000, "densityDpi": 160, "rotation": 0 });
            let button = |text: &str, right: u32| json!({ "class": "android.widget.Button", "shown": true, "enabled": true, "clickable": true, "text": text, "bounds": [0, 100, right, 200] });
            let rows = [button("Under", 400), button("Over", 300)];
            let root = json!({ "class": "android.widget.FrameLayout", "shown": true, "enabled": true, "bounds": [0, 0, 1000, 1000], "children": rows });
            let window = json!({ "name": "ViewRootImpl@1", "title": "dev.form/dev.form.Main", "type": 1, "frame": [0, 0, 1000, 1000], "focused": true, "appDisplay": display, "root": root });
            ok(json!({ "display": display, "windows": [window] }).to_string())
        }
        _ => ok("ok\n"),
    });
    let under = NodeTarget {
        role: "android.widget.Button".into(),
        identifier: None,
        label: Some("Under".into()),
        rect: Rect { x: 0.0, y: 100.0, width: 400.0, height: 100.0 },
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
        by_identifier: false,
    };
    engine.session().tap(&TapParams { point: Point { x: 200.0, y: 150.0 }, target: Some(under) }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 350 150"]);
}

#[test]
fn an_alert_is_answered_by_the_button_of_its_dialog() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => ALERT.to_vec(),
        "windows" => ALERT_WINDOWS.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    engine.session().alert(AlertAction::Accept, &call(10_000)).unwrap();
    assert_eq!(engine.changes(), ["input tap 874 1259"]);
}

#[test]
fn clipboard_shake_and_locale_work_and_validate_inputs() {
    let cancel_on_shake = Arc::new(Mutex::new(None::<CancelToken>));
    let cancel_handle = cancel_on_shake.clone();
    let fail_first_set = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_set = fail_first_set.clone();
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => WEB.to_vec(),
        "layers" => LAYERS.to_vec(),
        "sensor get accelerometer" => ok("accelerometer=1.5,9.5,0.2\n"),
        command if command.starts_with("sensor set accelerometer 30") => {
            if let Some(token) = cancel_handle.lock().unwrap().take() {
                token.cancel();
            }
            if fail_set.swap(false, Ordering::SeqCst) { b"ERR sensor busy\n".to_vec() } else { ok("ok\n") }
        }
        _ => ok("ok\n"),
    });
    let mut session = engine.session();

    // Clipboard requires the in-app server (UnsupportedCapability on an external app; AppNotOpen when none runs).
    assert_eq!(session.read_clipboard(&call(5000)).unwrap_err().code, DriverErrorCode::UnsupportedCapability);
    let socket = engine.home.create("demo").server_socket();
    let stored = Arc::new(Mutex::new(None::<String>));
    let box_clip = stored.clone();
    serve(&socket, move |operation, arguments| match operation {
        op if op == Operation::WriteClipboard as u8 => {
            *box_clip.lock().unwrap() = Some(String::from_utf8(arguments.to_vec()).unwrap());
            Vec::new()
        }
        op if op == Operation::ReadClipboard as u8 => match box_clip.lock().unwrap().clone() {
            None => 0xffff_u16.to_be_bytes().to_vec(),
            Some(text) => {
                let mut reply = 0xfffe_u16.to_be_bytes().to_vec();
                reply.extend((text.len() as u32).to_be_bytes());
                reply.extend(text.as_bytes());
                reply
            }
        },
        _ => Vec::new(),
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    assert_eq!(session.read_clipboard(&call(5000)).unwrap(), "");
    session.write_clipboard("na\u{ef}ve \u{1f389}", &call(5000)).unwrap();
    assert_eq!(session.read_clipboard(&call(5000)).unwrap(), "na\u{ef}ve \u{1f389}");

    // Shake alternates force and restores the previously read accelerometer pose.
    session.shake(&call(5000)).unwrap();
    let sets: Vec<_> = engine.changes().into_iter().filter(|command| command.starts_with("sensor set ")).collect();
    assert_eq!(sets.first().map(String::as_str), Some("sensor set accelerometer 30 30 30"));
    assert_eq!(sets.get(1).map(String::as_str), Some("sensor set accelerometer -30 -30 -30"));
    assert_eq!(sets.last().map(String::as_str), Some("sensor set accelerometer 1.5 9.5 0.2"));

    // Cancelling mid-shake deterministically restores the prior accelerometer reading.
    engine.asked.lock().unwrap().clear();
    let token = CancelToken::default();
    *cancel_on_shake.lock().unwrap() = Some(token.clone());
    let failure = session.shake(&Call::new("test", Duration::from_secs(5), token)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    assert_eq!(engine.changes().last().map(String::as_str), Some("sensor set accelerometer 1.5 9.5 0.2"));

    // Step 0 failing with delivered=true still restores the prior accelerometer reading.
    engine.asked.lock().unwrap().clear();
    fail_first_set.store(true, Ordering::SeqCst);
    let failure = session.shake(&call(5000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(engine.changes().last().map(String::as_str), Some("sensor set accelerometer 1.5 9.5 0.2"));

    // Locale rejects malformed tags and returns previous value on change and reset without dropping app_names.
    session.app_names.insert("dev.app".into(), Some("Demo".into()));
    for bad in ["en US", "", "en_US", "---", "fr-"] {
        assert_eq!(session.set_locale(Some(bad), &call(5000)).unwrap_err().code, DriverErrorCode::InvalidArgument, "{bad}");
    }
    assert_eq!(session.set_locale(Some("fr-FR"), &call(5000)).unwrap(), LocaleChange { previous: None });
    assert_eq!(session.set_locale(Some("ar-EG"), &call(5000)).unwrap(), LocaleChange { previous: Some("fr-FR".into()) });
    assert_eq!(session.set_locale(None, &call(5000)).unwrap(), LocaleChange { previous: Some("ar-EG".into()) });
    assert_eq!(session.app_names.get("dev.app").and_then(|name| name.as_deref()), Some("Demo"));
}

/// A tree says of a view whether something is over its center. One that never stops is touched ahead of that, and a button
/// that stays just in front of it there would take the tap. So it is read again, and is a covered element when the time
/// runs out, as on a device.
#[test]
fn a_view_that_never_stops_takes_no_tap_where_something_is_over_it_ahead() {
    let began = Instant::now();
    let mut frame = 0;
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => {
            // It goes down by 400 pixels a second, and what is over it begins a pixel below its center.
            let top = 200 + (began.elapsed().as_millis() * 2 / 5) as i32;
            let button = |id: &str, bounds: [i32; 4]| json!({ "class": "android.widget.Button", "id": id, "shown": true, "enabled": true, "clickable": true, "bounds": bounds });
            let display = json!({ "width": 1080, "height": 2400, "densityDpi": 420, "rotation": 0 });
            let rows = [button("row", [0, top, 1080, top + 200]), button("ahead", [0, top + 101, 1080, top + 400])];
            let root = json!({ "class": "android.widget.FrameLayout", "shown": true, "enabled": true, "bounds": [0, 0, 1080, 2400], "children": rows });
            let window = json!({ "name": "ViewRootImpl@1", "title": "dev.app/dev.app.Main", "type": 1, "frame": [0, 0, 1080, 2400], "focused": true, "appDisplay": display, "root": root });
            ok(json!({ "display": display, "windows": [window] }).to_string())
        }
        "layers" => {
            // It drew a frame since the last look.
            frame += 1;
            ok(json!({ "root": { "id": 0, "children": [{ "id": 3, "buffer": { "frame": frame } }] } }).to_string())
        }
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let tree = Screen::read_tree(&mut session, &call(5000)).unwrap();
    let node =
        shown_nodes(&tree, &Screen::geometry(&session)).into_iter().find(|node| node.identifier.as_deref().is_some_and(|id| id.ends_with("row"))).unwrap();
    assert!(node.hittable, "nothing is over its center");
    let target = NodeTarget {
        role: node.role,
        identifier: node.identifier,
        label: node.label,
        rect: node.rect,
        parent: None,
        secure: false,
        bundle_id: None,
        content: None,
        by_identifier: false,
    };
    let outcome = session.tap(&TapParams { point: node.rect.center(), target: Some(target) }, &call(2500));
    assert_eq!(engine.changes(), Vec::<String>::new(), "a tap there is one on what is over it");
    let failure = outcome.unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert!(failure.message.contains("something covers the element"), "{}", failure.message);
}

#[test]
fn missing_or_zero_density_dpi_keeps_dp_coordinates_finite() {
    for display in [
        json!({ "width": 1080, "height": 2400, "rotation": 0 }),
        json!({ "width": 1080, "height": 2400, "densityDpi": 0, "rotation": 0 }),
        json!({ "width": 1080, "height": 2400, "densityDpi": -160, "rotation": 0 }),
    ] {
        let dump = json!({
            "display": display,
            "windows": [{
                "type": 1,
                "frame": [0, 0, 1080, 2400],
                "root": { "shown": true, "bounds": [105, 210, 315, 630], "enabled": true, "clickable": true }
            }]
        });
        let views = read(dump.to_string().as_bytes(), &call(1000)).unwrap();
        assert_eq!(views.tree.display.density_dpi, 420);
        let geometry = crate::android::tree::Geometry::new(views.tree.display, AndroidCoordinates::Dp);
        let snap = crate::android::tree::snapshot(&views.tree, &geometry, &SnapshotParams { interactive_only: false }, &std::collections::HashMap::new());
        assert_eq!((snap.scale, snap.viewport), (2.625, ViewportSize { width: 1080.0 / 2.625, height: 2400.0 / 2.625 }));
        assert_eq!(snap.nodes[0].rect, Rect { x: 40.0, y: 80.0, width: 80.0, height: 160.0 });
    }
}

#[test]
fn set_location_rejects_out_of_range_or_non_finite_coordinates() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => COMPOSE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    for bad in [
        LocationParams { latitude: 90.1, longitude: 0.0 },
        LocationParams { latitude: -90.1, longitude: 0.0 },
        LocationParams { latitude: 0.0, longitude: 180.1 },
        LocationParams { latitude: 0.0, longitude: -180.1 },
        LocationParams { latitude: f64::NAN, longitude: 0.0 },
        LocationParams { latitude: 0.0, longitude: f64::INFINITY },
    ] {
        let err = session.set_location(&bad, &call(1000)).unwrap_err();
        assert_eq!((err.code, err.delivered), (DriverErrorCode::InvalidArgument, false), "{bad:?}");
    }
    assert_eq!(engine.changes(), Vec::<String>::new());
}

#[test]
fn step_swipes_and_drags_use_the_server_with_deceleration_and_overshoot() {
    let engine = FakeEngine::replying(|command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let drags = Arc::new(Mutex::new(Vec::new()));
    let logged = drags.clone();
    serve(&socket, move |operation, arguments| {
        if operation == Operation::Drag as u8 {
            logged.lock().unwrap().push(arguments.to_vec());
        }
        if operation == Operation::Tree as u8 { accessible_screen("dev.app/dev.app.Main") } else { Vec::new() }
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();

    let (from, to) = (Point { x: 100.0, y: 800.0 }, Point { x: 100.0, y: 200.0 });
    session.swipe(&SwipeParams { from, to, duration_ms: 800 }, &call(5000)).unwrap();
    session.swipe(&SwipeParams { from, to, duration_ms: 150 }, &call(5000)).unwrap();
    session.drag(&DragParams { from, to, hold_ms: 200, duration_ms: 300, target: None }, &call(5000)).unwrap();
    assert!(engine.changes().is_empty(), "swipes and drags go through the server when it runs");

    let core = Path::new(env!("CARGO_MANIFEST_DIR")).join("android-server/java/dev/e2e/android/Core.java");
    let core = std::fs::read_to_string(core).unwrap();
    let (_, reads) = core.split_once("input.drag(").unwrap();
    let (reads, _) = reads.split_once(");").unwrap();
    let decode = |bytes: &[u8]| {
        let mut rest = bytes;
        let out: Vec<String> = reads
            .split(", ")
            .map(|read| {
                let size = match read {
                    "in.readFloat()" | "in.readInt()" => 4,
                    "in.readBoolean()" => 1,
                    _ => panic!("unknown Core.java drag read: {read}"),
                };
                let part = rest.split_off(..size).unwrap_or_else(|| panic!("short drag payload: {bytes:?}"));
                match read {
                    "in.readFloat()" => f32::from_be_bytes(part.try_into().unwrap()).to_string(),
                    "in.readInt()" => i32::from_be_bytes(part.try_into().unwrap()).to_string(),
                    "in.readBoolean()" => (part != [0]).to_string(),
                    _ => unreachable!(),
                }
            })
            .collect();
        assert!(rest.is_empty(), "trailing drag bytes: {rest:?}");
        out
    };
    let drags = drags.lock().unwrap();
    assert_eq!(drags.len(), 3);
    assert_eq!(decode(&drags[0]), ["100", "800", "100", "200", "0", "400", "0", "true", "0"]);
    assert_eq!(decode(&drags[1]), ["100", "800", "100", "200", "0", "150", "0", "false", "0"]);
    assert_eq!(decode(&drags[2]), ["100", "800", "100", "200", "200", "300", "100", "false", "4"]);

    // Without a server, fallback drags still overshoot by 4 px and clamp within display bounds.
    session.server = None;
    session.drag(&DragParams { from, to, hold_ms: 0, duration_ms: 0, target: None }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input down 100 800", "input move 100 200", "input move 100 196", "input move 100 200", "input up 100 200"]);
    engine.asked.lock().unwrap().clear();
    session.drag(&DragParams { from, to: Point { x: 100.0, y: 2.0 }, hold_ms: 0, duration_ms: 0, target: None }, &call(5000)).unwrap();
    assert_eq!(engine.changes(), ["input down 100 800", "input move 100 2", "input move 100 0", "input move 100 2", "input up 100 2"]);
}

#[test]
fn a_point_tap_waits_for_a_timed_out_server_drag_to_finish() {
    let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_finished_at_tap = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (check_done, record_done) = (finished.clone(), saw_finished_at_tap.clone());
    let engine = FakeEngine::replying(move |command| match command {
        "ping" => ok("pong\n"),
        "dump-views" => REACT_NATIVE.to_vec(),
        "layers" => LAYERS.to_vec(),
        "input ime" => SECURE_IME.to_vec(),
        "input tap 100 100" => {
            record_done.store(check_done.load(Ordering::SeqCst), Ordering::SeqCst);
            ok("ok\n")
        }
        _ => ok("ok\n"),
    });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    let done = finished.clone();
    serve(&socket, move |operation, _| {
        if operation == Operation::Drag as u8 {
            std::thread::sleep(Duration::from_millis(250));
            done.store(true, Ordering::SeqCst);
        }
        Vec::new()
    });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    let (from, to) = (Point { x: 100.0, y: 800.0 }, Point { x: 100.0, y: 200.0 });
    let timed_out = session.swipe(&SwipeParams { from, to, duration_ms: 250 }, &call(50)).unwrap_err();
    assert_eq!((timed_out.code, timed_out.delivered), (DriverErrorCode::Timeout, true));
    assert!(!finished.load(Ordering::SeqCst), "the drag is still running on the server");

    session.tap(&TapParams { point: Point { x: 100.0, y: 100.0 }, target: None }, &call(5000)).unwrap();
    assert!(saw_finished_at_tap.load(Ordering::SeqCst), "the drag had already finished when the engine received the tap");
    assert_eq!(engine.changes(), ["input tap 100 100"]);
}

#[test]
fn an_endless_animation_waits_once_for_drawing_and_resets_after_a_swipe() {
    let target_of = |session: &mut ApksimSession| {
        let screen = session.snapshot(&WHOLE, &call(5000)).unwrap();
        let field = screen.nodes.iter().find(|node| node.identifier.as_deref() == Some("name-input")).unwrap();
        TapParams {
            point: field.rect.center(),
            target: Some(NodeTarget {
                role: field.role.clone(),
                identifier: field.identifier.clone(),
                label: field.label.clone(),
                rect: field.rect,
                parent: None,
                secure: false,
                bundle_id: Some("dev.app".into()),
                content: None,
                by_identifier: true,
            }),
        }
    };

    // Moving pixels: first tap hits STOPS_DRAWING timeout, second tap skips waiting, swipe resets.
    let engine = drawing(|frame| if frame % 2 == 0 { 0 } else { 255 });
    let mut session = engine.session();
    let socket = engine.home.create("demo").server_socket();
    serve(&socket, |operation, _| if operation == Operation::Tree as u8 { accessible_screen("dev.app/dev.app.Main") } else { Vec::new() });
    session.server = Server::connect(&socket, &call(5000)).unwrap();
    let params = target_of(&mut session);
    let screenshots = || engine.asked.lock().unwrap().iter().filter(|command| *command == "screenshot").count();

    session.tap(&params, &call(5000)).unwrap();
    let after_first = screenshots();
    assert!(after_first > 0, "the first tap waits for the screen to stop drawing");

    session.tap(&params, &call(5000)).unwrap();
    assert_eq!(screenshots(), after_first, "subsequent taps on an endless animation do not re-wait");

    session.swipe(&SwipeParams { from: Point { x: 100.0, y: 800.0 }, to: Point { x: 100.0, y: 200.0 }, duration_ms: 150 }, &call(5000)).unwrap();
    session.tap(&params, &call(5000)).unwrap();
    assert!(screenshots() > after_first, "a tap after a swipe waits again");

    // Constant-picture spinner (settles via picture comparison at ~700 ms): still holds drawing so later taps skip waiting.
    let spinner = drawing(|_| 200);
    let mut spinner_session = spinner.session();
    let spinner_socket = spinner.home.create("demo").server_socket();
    serve(&spinner_socket, |operation, _| if operation == Operation::Tree as u8 { accessible_screen("dev.app/dev.app.Main") } else { Vec::new() });
    spinner_session.server = Server::connect(&spinner_socket, &call(5000)).unwrap();
    let spinner_params = target_of(&mut spinner_session);
    let spinner_shots = || spinner.asked.lock().unwrap().iter().filter(|command| *command == "screenshot").count();

    spinner_session.tap(&spinner_params, &call(5000)).unwrap();
    spinner_session.tap(&spinner_params, &call(5000)).unwrap();
    let settled_shots = spinner_shots();
    assert!(settled_shots > 0);
    spinner_session.tap(&spinner_params, &call(5000)).unwrap();
    assert_eq!(spinner_shots(), settled_shots, "a spinner that settled visually still skips waiting once LONGEST has elapsed");
}
