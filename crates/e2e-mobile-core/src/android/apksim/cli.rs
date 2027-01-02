//! The `android` command, for the few things no socket does: `install`, `uninstall`, `list`, and `run`.

use super::instance::{Instance, is_package};
use super::server::Server;
use crate::android::adb::quiet;
use crate::android::artifacts;
use crate::call::Call;
use crate::types::{DriverFailure, InstalledAppInfo, Outcome};
use serde::Deserialize;
use std::ffi::OsString;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

/// Turns apksim on in the CLI.
const FEATURE: &str = "ANDROID_CLI_APKSIM";
const ARGUMENTS: [&str; 3] = ["--no-metrics", "apksim", "--"];

const POLL: Duration = Duration::from_millis(10);

/// How long an app gets to end by itself.
pub(super) const QUITS: Duration = Duration::from_secs(2);

/// What a killed process still takes to be gone.
const DIES: Duration = Duration::from_secs(2);

/// How long the output of a command that ended may take to end too. What the command left running can hold it open for good.
const DRAINS: Duration = Duration::from_secs(1);

/// What an app gets of this process's environment, with every name that starts like one of `PASSED_PREFIXES`. The rest can hold
/// the keys of models and of CI, and an app here has no sandbox.
const PASSED: [&str; 15] = [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "TERM",
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "ANDROID_USER_HOME",
    "ANDROID_AVD_HOME",
    FEATURE,
    "JAVA_HOME",
];
const PASSED_PREFIXES: [&str; 3] = ["LC_", "XDG_", "DROIDSIM_"];

/// Runs its arguments, and ends with their exit status. A background watcher waits on a pipe from this process, which closes
/// however this process ends, and then takes the app along: an app nobody sees would hold some 400 MB for good.
const WARDEN: &str =
    r#"exec 3<&0 </dev/null; { read -r _ <&3; kill -KILL 0; } & "$@" 3<&-; code=$?; kill -KILL $! 2>/dev/null; wait $! 2>/dev/null; exit $code"#;

pub struct Cli {
    program: PathBuf,
}

fn user_home() -> Option<PathBuf> {
    let named = std::env::var_os("ANDROID_USER_HOME").filter(|home| !home.is_empty()).map(PathBuf::from);
    named.or_else(|| std::env::home_dir().map(|home| home.join(".android")))
}

/// The SDK's old `tools` directory had an `android` of its own, which is another program.
fn is_retired(directory: &Path) -> bool {
    std::fs::read_to_string(directory.join("source.properties"))
        .is_ok_and(|properties| properties.lines().any(|line| line.replace(' ', "") == "Pkg.Path=tools"))
}

fn program() -> Option<PathBuf> {
    let runs = |path: &PathBuf| std::fs::metadata(path).is_ok_and(|seen| seen.is_file() && seen.permissions().mode() & 0o111 != 0);
    std::env::split_paths(&std::env::var_os("PATH")?).filter(|directory| !is_retired(directory)).map(|directory| directory.join("android")).find(runs)
}

/// The versions of apksim the CLI has downloaded.
fn packs() -> Vec<String> {
    let Some(home) = user_home() else { return Vec::new() };
    let entries = std::fs::read_dir(home.join("cli").join("packs")).into_iter().flatten().flatten();
    entries.filter(|entry| entry.path().join("apksim").is_dir()).filter_map(|entry| entry.file_name().into_string().ok()).collect()
}

fn passed(variables: impl Iterator<Item = (OsString, OsString)>) -> impl Iterator<Item = (OsString, OsString)> {
    let passes = |name: &str| PASSED.contains(&name) || PASSED_PREFIXES.iter().any(|prefix| name.starts_with(prefix));
    variables.filter(move |(name, _)| name.to_str().is_some_and(passes))
}

/// A process with apksim on, none of this one's secrets, and nothing it writes open to other users: an instance that others can
/// write in is refused.
fn apart(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = quiet(program);
    command.env_clear().envs(passed(std::env::vars_os())).env(FEATURE, "1");
    // SAFETY: between fork and exec it only calls `umask`, which is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::umask(libc::umask(0o022) | 0o022);
            Ok(())
        });
    }
    command
}

/// What a stream says, as it comes. The thread ends with the stream, or with the first piece that nobody takes.
fn pieces(mut stream: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        let mut piece = [0; 8 * 1024];
        loop {
            match stream.read(&mut piece) {
                Ok(0) => break,
                Ok(count) if sender.send(piece[..count].to_vec()).is_ok() => {}
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                _ => break,
            }
        }
    });
    receiver
}

/// All of a stream, or what there is of it when the call is over.
fn whole(pieces: &Receiver<Vec<u8>>, call: &Call) -> String {
    let mut bytes = Vec::new();
    loop {
        match pieces.recv_timeout(POLL) {
            Ok(piece) => bytes.extend(piece),
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if call.check().is_err() {
            break;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// What the launcher takes before the arguments of the engine. `am instrument` of the CLI opens no control socket and draws
/// without the GPU, and `run` with an app does both, so these make the one like the other while keeping headless audio off.
const SETTINGS: [&str; 4] =
    ["control_socket = on", "sysprop = droidsim.renderer=auto", "sysprop = droidsim.audio=null", "sysprop = droidsim.anr_timeout_ms=5000"];

/// The time zone of Java in an engine. No setting or property moves it.
const ZONE: &str = "UTC";

/// What `list --json` says of an app.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    package_name: String,
    #[serde(default)]
    version_code: u64,
    label: Option<String>,
    #[serde(default)]
    activities: Vec<Activity>,
    #[serde(default)]
    instrumentations: Vec<Instrumentation>,
}

#[derive(Deserialize)]
struct Activity {
    name: String,
    #[serde(default)]
    main: bool,
    #[serde(default)]
    launcher: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Instrumentation {
    target_package: Option<String>,
}

/// On-disk registry (`data/system/packages.json`) kept by apksim's package manager. Reading version 1 directly avoids
/// spawning the JVM-backed `android apksim -- list --json` CLI (hundreds of ms) while falling back cleanly on any schema change.
#[derive(Deserialize)]
struct PackagesFile {
    version: u32,
    packages: Vec<Listed>,
}

fn read_packages(instance: &Instance) -> Option<Vec<App>> {
    use std::os::unix::fs::OpenOptionsExt;
    const MOST_PACKAGES: u64 = 16 << 20;
    let path = instance.directory.join("data").join("system").join("packages.json");
    if path.ancestors().take_while(|part| *part != instance.directory).any(|part| part.is_symlink()) {
        return None;
    }
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MOST_PACKAGES {
        return None;
    }
    let mut text = String::new();
    file.take(MOST_PACKAGES + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > MOST_PACKAGES {
        return None;
    }
    let registry: PackagesFile = serde_json::from_str(&text).ok()?;
    (registry.version == 1).then(|| registry.packages.into_iter().map(App::from).collect())
}

/// An installed app, and what it takes to start it.
pub struct App {
    pub info: InstalledAppInfo,
    pub version_code: u64,
    /// The activity a launcher starts: the first that asks for one, or else the first main one.
    pub entry: Option<String>,
    /// The app its instrumentation runs in.
    pub target: Option<String>,
}

impl From<Listed> for App {
    fn from(app: Listed) -> Self {
        let entry = app.activities.iter().find(|activity| activity.main && activity.launcher).or_else(|| app.activities.iter().find(|activity| activity.main));
        Self {
            entry: entry.map(|activity| activity.name.clone()),
            target: app.instrumentations.into_iter().find_map(|instrumentation| instrumentation.target_package),
            version_code: app.version_code,
            info: InstalledAppInfo { bundle_id: app.package_name, name: app.label },
        }
    }
}

/// What a finished command wrote.
struct Said {
    success: bool,
    output: String,
    errors: String,
}

impl Said {
    /// The line that says how it went. The rest is the engine's log.
    fn verdict(&self) -> Option<&str> {
        self.output.lines().chain(self.errors.lines()).map(str::trim).find(|line| line.starts_with("Failure") || line.starts_with("Error"))
    }
}

impl Cli {
    /// The CLI fetches apksim when it is first asked for, which is a download nobody asked a test for. So a missing one is a
    /// failure here.
    pub fn find(call: &Call) -> Outcome<Self> {
        let program = program().ok_or_else(|| {
            DriverFailure::engine(format!("{}: the `android` command is not on PATH, which apksim comes with", call.label()))
                .with_hint("install the Android CLI from https://developer.android.com/tools/agents/android-cli")
        })?;
        if packs().is_empty() {
            return Err(DriverFailure::engine(format!("{}: the Android CLI has not downloaded apksim yet", call.label()))
                .with_hint("run `ANDROID_CLI_APKSIM=1 android apksim -- instances` once"));
        }
        Ok(Self { program })
    }

    /// What `doctor` says of it.
    pub fn describe(&self) -> String {
        format!("{} has apksim {}", self.program.display(), packs().join(", "))
    }

    fn command(&self) -> Command {
        let mut command = apart(&self.program);
        command.args(ARGUMENTS);
        command
    }

    fn spawn(&self, arguments: &[&str], instance: &Instance, call: &Call) -> Outcome<Child> {
        call.check()?;
        let mut command = self.command();
        command.args(arguments).args(["--instance", &instance.name]).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
        command.spawn().map_err(|error| self.not_run(&error, call))
    }

    /// Waits for the end of a command. A cancelled one is killed with what it started.
    fn finish(&self, mut child: Child, call: &Call) -> Outcome<Said> {
        let (output, errors) = (child.stdout.take().map(pieces), child.stderr.take().map(pieces));
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => call.wait(POLL).inspect_err(|_| kill_group(&mut child))?,
                Err(error) => {
                    kill_group(&mut child);
                    return Err(self.not_run(&error, call));
                }
            }
        };
        let draining = call.capped(DRAINS);
        let text = |stream: Option<Receiver<Vec<u8>>>| stream.map(|pieces| whole(&pieces, &draining)).unwrap_or_default();
        Ok(Said { success: status.success(), output: text(output), errors: text(errors) })
    }

    /// Runs a command that changes the instance, which it may have done from its start on.
    fn change(&self, arguments: &[&str], instance: &Instance, call: &Call) -> Outcome<Said> {
        let child = self.spawn(arguments, instance, call)?;
        self.finish(child, call).map_err(DriverFailure::delivered)
    }

    fn not_run(&self, error: &std::io::Error, call: &Call) -> DriverFailure {
        DriverFailure::engine(format!("{}: could not run {}: {error}", call.label(), self.program.display()))
    }

    /// Installs an APK, and answers with its package.
    pub fn install(&self, apk: &str, instance: &Instance, call: &Call) -> Outcome<String> {
        let said = self.change(&["install", apk], instance, call)?;
        let package = said.output.lines().find_map(|line| line.trim().strip_prefix("Success:")?.split_whitespace().next());
        if let Some(package) = package.filter(|_| said.success) {
            // The name is about to be a part of a path that is emptied.
            return if is_package(package) {
                Ok(package.to_owned())
            } else {
                Err(DriverFailure::engine(format!("{}: apksim installed {apk}, and did not name its package", call.label())).delivered())
            };
        }
        let reason = said.verdict().unwrap_or("it gave no reason");
        let failure = DriverFailure::engine(format!("{}: apksim did not install {apk}: {reason}", call.label())).delivered();
        if said.output.contains("INSTALL_FAILED_NO_MATCHING_ABIS") || said.errors.contains("INSTALL_FAILED_NO_MATCHING_ABIS") {
            let reported = [&said.errors, &said.output].into_iter().find_map(|text| {
                let tail = text.split_once("supports ")?.1;
                let token = tail.trim_start().split(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '_' | '-')).next()?;
                (!token.is_empty()).then_some(token)
            });
            let abi = reported.unwrap_or(if cfg!(target_arch = "aarch64") { "arm64-v8a" } else { "x86_64" });
            return Err(failure.with_hint(format!("build the APK with native libraries for this machine's ABI ({abi})")));
        }
        Err(failure)
    }

    pub fn uninstall(&self, package: &str, instance: &Instance, call: &Call) -> Outcome<()> {
        let said = self.change(&["uninstall", package], instance, call)?;
        if said.success {
            return Ok(());
        }
        let reason = said.verdict().unwrap_or("it gave no reason");
        Err(DriverFailure::engine(format!("{}: apksim did not remove {package}: {reason}", call.label())).delivered())
    }

    pub fn list(&self, instance: &Instance, call: &Call) -> Outcome<Vec<App>> {
        call.check()?;
        if let Some(apps) = read_packages(instance) {
            call.check()?;
            return Ok(apps);
        }
        let said = self.finish(self.spawn(&["list", "--json"], instance, call)?, call)?;
        let apps: Vec<Listed> = serde_json::from_str(said.output.trim())
            .map_err(|_| DriverFailure::engine(format!("{}: apksim did not list its apps: {}", call.label(), said.verdict().unwrap_or("it gave no reason"))))?;
        Ok(apps.into_iter().map(App::from).collect())
    }

    /// Starts an engine of its own for the app that this driver's server is an instrumentation of. The server listens at
    /// `socket`, and the app shows nothing until it is asked to. The engine writes every text that is typed to its output, so
    /// that goes nowhere.
    pub fn start(&self, socket: &Path, instance: &Instance, locale: Option<&str>, call: &Call) -> Outcome<Engine> {
        call.check()?;
        let mut command = apart("/bin/sh");
        command.args(["-c", WARDEN, "e2e-apksim"]).arg(&self.program).args(ARGUMENTS).stdin(Stdio::piped());
        // Settings of the user's own could open a window or keep a log.
        command.env("DROIDSIM_CONFIG", "none");
        // Java keeps UTC in an engine whatever the host's zone is, and native code follows the host's. Left alone, a time that
        // the app's JavaScript made reads hours off in a dialog of Android's, so both get the one zone that Java has.
        command.env("TZ", ZONE);
        command.args(start_words(instance, locale)).arg(socket);
        // SAFETY: between fork and exec it only calls `setsid`, which is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                // Away from the terminal, whose Ctrl-C is not for the app, and in a group that a kill reaches whole.
                if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
            });
        }
        command.spawn().map(Engine).map_err(|error| self.not_run(&error, call))
    }
}

/// What `Cli::start` asks the CLI for, but for the socket at its end.
fn start_words(instance: &Instance, locale: Option<&str>) -> Vec<String> {
    let mut words = vec!["run".to_owned(), "--instance".to_owned(), instance.name.clone()];
    words.extend(SETTINGS.iter().flat_map(|setting| ["--set", setting]).map(str::to_owned));
    if let Some(tag) = locale {
        words.extend(["--set".to_owned(), format!("sysprop = ro.product.locale={tag}")]);
    }
    words.extend(["--".to_owned(), format!("--instrument={}", artifacts::INSTRUMENTATION)]);
    words.extend(["-w", "--headless", "-e", "socket"].map(str::to_owned));
    words
}

/// The command that `Cli::start` runs, for somebody to run by hand and read what the engine says, which no session keeps.
pub fn start_line(socket: &Path, instance: &Instance, locale: Option<&str>) -> String {
    let quoted = |word: String| if word.contains(' ') { format!("'{word}'") } else { word };
    let words: Vec<String> = start_words(instance, locale).into_iter().map(quoted).collect();
    format!("DROIDSIM_CONFIG=none {FEATURE}=1 android apksim -- {} '{}'", words.join(" "), socket.display())
}

fn kill_group(child: &mut Child) {
    // SAFETY: the child is not reaped yet, so its id, which is its group's too, is no other process's.
    unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    let _ = child.wait();
}

/// An engine this process started: the warden, the CLI, and the app under it. It ends with this value.
pub struct Engine(Child);

impl Engine {
    /// Whether it ended by itself, and its exit code when it exited normally. The child is left to reap: until then its id,
    /// and its group's, is no other process's.
    pub fn exit_code(&self) -> Option<Option<i32>> {
        // SAFETY: a siginfo is plain data, and `waitid` writes nothing but it.
        unsafe {
            let mut seen: libc::siginfo_t = std::mem::zeroed();
            let asked = libc::waitid(libc::P_PID, self.0.id(), &mut seen, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT);
            if asked != 0 {
                return Some(None);
            }
            if seen.si_pid() == 0 {
                return None;
            }
            Some((seen.si_code == libc::CLD_EXITED).then(|| seen.si_status()))
        }
    }

    pub fn has_ended(&self) -> bool {
        self.exit_code().is_some()
    }

    /// Asks it to end, and kills what is left after a while. Once it ended by itself, whoever answers in the instance is an app of
    /// somebody else's. The app leaves its screens when it is asked, and stays until `server` hangs up.
    pub fn stop(self, instance: &Instance, server: Option<Server>, call: &Call) {
        if self.has_ended() {
            return;
        }
        let asked = call.cleanup(QUITS);
        // The answer may not come, as the engine ends on it.
        let _ = instance.control().act("quit", &asked);
        drop(server);
        while !self.has_ended() && asked.wait(POLL).is_ok() {}
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        kill_group(&mut self.0);
    }
}

/// Ends an engine this process did not start. It is asked and never killed: nobody said that it may be lost.
pub fn quit(instance: &Instance, call: &Call) -> Outcome<()> {
    let control = instance.control();
    let asked = Instant::now();
    // One that hangs does not answer, and one that ends may not either. Whether it listens says which it was.
    let _ = control.act("quit", &call.capped(QUITS));
    call.check().map_err(DriverFailure::delivered)?;
    while control.listens() {
        if asked.elapsed() >= QUITS + DIES {
            return Err(DriverFailure::engine(format!("{}: the app that runs in {} does not end", call.label(), super::id_of(&instance.name)))
                .with_hint("something else started it: end it there")
                .delivered());
        }
        call.wait(POLL).map_err(DriverFailure::delivered)?;
    }
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::android::adb::tests::call;
    use crate::types::DriverErrorCode;

    /// A CLI that is this script. Another process writes it: a program cannot start while it is open for writing, as it would be
    /// in every process that a test forks meanwhile.
    pub fn scripted(directory: &Path, script: &str) -> Cli {
        std::fs::create_dir_all(directory).unwrap();
        let program = directory.join("android");
        let write = r#"printf '#!/bin/sh\n%s\n' "$2" > "$1" && chmod 755 "$1""#;
        assert!(Command::new("/bin/sh").args(["-c", write, "sh"]).arg(&program).arg(script).status().unwrap().success());
        Cli { program }
    }

    /// An engine whose app writes down its environment, its arguments, and which process it is, and then never ends by itself.
    pub fn started(directory: &Path) -> (Engine, libc::pid_t) {
        let says = directory.join("pid");
        let script = "env > '{0}.env'\nprintf '%s\\n' \"$@\" > '{0}.args'\necho $$ > '{0}.part' && mv '{0}.part' '{0}'\nexec sleep 600";
        let cli = scripted(directory, &script.replace("{0}", &says.display().to_string()));
        let engine = cli.start(&directory.join("e2e.sock"), &instance(directory), None, &call(30_000)).unwrap();
        let waiting = call(30_000);
        let pid = loop {
            if let Ok(pid) = std::fs::read_to_string(&says) {
                break pid.trim().parse().unwrap();
            }
            waiting.wait(POLL).expect("the app starts");
        };
        std::fs::remove_file(says).unwrap();
        (engine, pid)
    }

    pub fn kill(pid: libc::pid_t) {
        // SAFETY: takes no memory of this process.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }

    fn instance(directory: &Path) -> Instance {
        Instance { name: "demo".into(), directory: directory.to_owned() }
    }

    fn scratch(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("e2e-apksim-cli-{name}-{}", std::process::id()))
    }

    fn is_alive(pid: libc::pid_t) -> bool {
        // SAFETY: signal zero only asks whether the process is there.
        if unsafe { libc::kill(pid, 0) } != 0 {
            return false;
        }
        // In a container whose PID 1 (such as `tail -f /dev/null`) never reaps orphans, a killed grandchild stays a zombie and
        // `kill(pid, 0)` still answers 0.
        #[cfg(target_os = "linux")]
        if let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status"))
            && status.lines().any(|line| line.starts_with("State:") && line.contains('Z'))
        {
            return false;
        }
        true
    }

    fn wait_until_gone(pid: libc::pid_t) {
        let waiting = call(30_000);
        while is_alive(pid) {
            waiting.wait(POLL).expect("the app ends");
        }
    }

    #[test]
    fn an_app_ends_with_its_session_and_with_the_process_that_started_it() {
        let directory = scratch("ends");
        let (engine, pid) = started(&directory);
        assert!(!engine.has_ended());
        drop(engine);
        wait_until_gone(pid);

        let (mut engine, pid) = started(&directory);
        // All that is left of a process that was killed: its end of the pipe closes.
        drop(engine.0.stdin.take());
        wait_until_gone(pid);
        drop(engine);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn an_app_gets_no_secret_of_the_environment() {
        let kept = ["HOME", "PATH", "TMPDIR", "LC_ALL", "XDG_RUNTIME_DIR", "ANDROID_CLI_APKSIM", "ANDROID_USER_HOME", "DROIDSIM_ROOT", "JAVA_HOME"];
        let secret = ["AI_GATEWAY_API_KEY", "GITHUB_TOKEN", "ANDROID_KEYSTORE_PASSWORD", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD", "MY_HOME", "home"];
        let all = kept.iter().chain(&secret).map(|name| (OsString::from(name), OsString::from("value")));
        assert_eq!(passed(all).map(|(name, _)| name).collect::<Vec<_>>(), kept);

        let directory = scratch("env");
        drop(started(&directory));
        let environment = std::fs::read_to_string(directory.join("pid.env")).unwrap();
        let has = |start: &str| environment.lines().any(|line| line.starts_with(start));
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some() && !has("CARGO_"), "cargo's variables stand in for a secret");
        assert!(has("PATH=") && has("HOME=") && has("ANDROID_CLI_APKSIM=1") && has("DROIDSIM_CONFIG=none"), "{environment}");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn native_code_of_an_app_gets_the_time_zone_that_java_keeps_in_an_engine() {
        let directory = scratch("zone");
        drop(started(&directory));
        let environment = std::fs::read_to_string(directory.join("pid.env")).unwrap();
        assert_eq!(environment.lines().filter(|line| line.starts_with("TZ=")).collect::<Vec<_>>(), ["TZ=UTC"]);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn an_engine_runs_the_server_in_the_app_and_still_listens_for_commands() {
        let directory = scratch("args");
        drop(started(&directory));
        let arguments = std::fs::read_to_string(directory.join("pid.args")).unwrap();
        let socket = directory.join("e2e.sock");
        let (launcher, engine) = arguments.split_once("\n--\n--instrument=").expect("the engine's own arguments follow the launcher's");
        assert!(
            launcher.starts_with("--no-metrics\napksim\n--\nrun\n--instance\ndemo\n")
                && launcher.contains("\n--set\ncontrol_socket = on")
                && launcher.contains("\n--set\nsysprop = droidsim.audio=null"),
            "{launcher}"
        );
        assert_eq!(engine, format!("dev.e2e.android/.EngineInstrumentation\n-w\n--headless\n-e\nsocket\n{}\n", socket.display()));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn an_app_starts_with_the_activity_a_launcher_shows_and_a_server_names_its_app() {
        let directory = scratch("list");
        let listed = serde_json::json!([
            { "packageName": "dev.app", "versionCode": 7, "versionName": "1.2", "label": "App", "activities": [
                { "name": "dev.app.Share", "main": false, "launcher": false },
                { "name": "dev.app.Debug", "main": true, "launcher": false },
                { "name": "dev.app.Main", "main": true, "launcher": true },
            ], "instrumentations": [] },
            { "packageName": "dev.e2e.android", "versionCode": 9, "activities": [{ "name": "android.app.AppDetailsActivity", "main": false, "launcher": false }],
              "instrumentations": [{ "name": "dev.e2e.android.EngineInstrumentation", "targetPackage": "dev.app" }] },
        ]);
        let cli = scripted(&directory, &format!("cat <<'JSON'\n{listed}\nJSON"));
        let apps = cli.list(&instance(&directory), &call(30_000)).unwrap();
        let [app, server] = &apps[..] else { panic!("two apps") };
        assert_eq!((app.info.bundle_id.as_str(), app.entry.as_deref(), app.target.as_deref(), app.version_code), ("dev.app", Some("dev.app.Main"), None, 7));
        assert_eq!((server.entry.as_deref(), server.target.as_deref(), server.version_code), (None, Some("dev.app"), 9));

        // Reading `data/system/packages.json` (version 1) succeeds without invoking the CLI, and unknown versions or symlinks fall back.
        let missing_cli = Cli { program: directory.join("missing") };
        let inst = instance(&directory);
        let system = inst.directory.join("data").join("system");
        std::fs::create_dir_all(&system).unwrap();
        let registry = system.join("packages.json");
        std::fs::write(&registry, format!(r#"{{"version": 1, "packages": {listed}}}"#)).unwrap();
        let fast = missing_cli.list(&inst, &call(30_000)).unwrap();
        assert_eq!(fast.len(), 2);
        assert_eq!(fast[0].info.bundle_id, "dev.app");
        assert_eq!(missing_cli.list(&inst, &call(0)).err().map(|failure| failure.code), Some(DriverErrorCode::Timeout));
        std::fs::write(&registry, r#"{"version": 2, "packages": []}"#).unwrap();
        assert_eq!(cli.list(&inst, &call(30_000)).unwrap().len(), 2, "unknown schema version falls back to CLI");
        std::fs::write(&registry, "{truncated").unwrap();
        assert!(read_packages(&inst).is_none(), "truncated packages.json falls back to CLI");
        std::fs::remove_file(&registry).unwrap();
        let outside = directory.join("outside.json");
        std::fs::write(&outside, format!(r#"{{"version": 1, "packages": {listed}}}"#)).unwrap();
        std::os::unix::fs::symlink(&outside, &registry).unwrap();
        assert!(read_packages(&inst).is_none(), "symlinked packages.json is ignored");
        std::fs::remove_dir_all(&system).unwrap();
        let outside_dir = directory.join("outside-system");
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(outside_dir.join("packages.json"), format!(r#"{{"version": 1, "packages": {listed}}}"#)).unwrap();
        std::os::unix::fs::symlink(&outside_dir, &system).unwrap();
        assert!(read_packages(&inst).is_none(), "symlinked ancestor directory is ignored");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn an_install_answers_with_nothing_but_a_package() {
        let directory = scratch("package");
        // The fifth word is the APK.
        let cli = scripted(&directory, "echo \"Success: $5\"");
        let install = |says: &str| cli.install(says, &instance(&directory), &call(30_000)).map_err(|failure| (failure.code, failure.delivered));
        assert_eq!(install("dev.app"), Ok("dev.app".to_owned()));
        for odd in ["../..", "/", "/Users/me", "dev.app/../..", "-rf", "app"] {
            assert_eq!(install(odd), Err((DriverErrorCode::EngineFailure, true)), "{odd}");
        }
        let wrong_abi =
            scripted(&directory, "echo 'Failure [INSTALL_FAILED_NO_MATCHING_ABIS: native code for [x86_64], droidsim supports arm64-v8a]' >&2; exit 1");
        let failure = wrong_abi.install("x86.apk", &instance(&directory), &call(30_000)).unwrap_err();
        assert!(failure.hint.as_deref().is_some_and(|hint| hint.contains("machine's ABI (arm64-v8a)")), "{failure:?}");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_command_ends_though_something_it_started_holds_its_output() {
        let directory = scratch("held");
        let left = directory.join("left");
        let cli = scripted(&directory, &format!("sleep 60 &\necho $! > '{}'\necho 'Success: dev.app'", left.display()));
        let asked = Instant::now();
        assert_eq!(cli.install("app.apk", &instance(&directory), &call(60_000)), Ok("dev.app".to_owned()));
        assert!(asked.elapsed() < Duration::from_secs(30));
        kill(std::fs::read_to_string(left).unwrap().trim().parse().unwrap());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_command_changed_something_only_once_it_started() {
        let directory = scratch("delivered");
        let instance = instance(&directory);
        let outcomes = |cli: &Cli, time: u64| {
            let installed = cli.install("app.apk", &instance, &call(time)).unwrap_err();
            let removed = cli.uninstall("dev.app", &instance, &call(time)).unwrap_err();
            [installed, removed].map(|failure| (failure.code, failure.delivered))
        };
        let missing = Cli { program: directory.join("missing") };
        assert_eq!(outcomes(&missing, 30_000), [(DriverErrorCode::EngineFailure, false); 2]);
        assert_eq!(outcomes(&missing, 0), [(DriverErrorCode::Timeout, false); 2]);
        let endless = scripted(&directory, "exec sleep 600");
        assert_eq!(outcomes(&endless, 500), [(DriverErrorCode::Timeout, true); 2]);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn the_warden_preserves_the_engines_exit_code() {
        let directory = scratch("exit-code");
        let instance = instance(&directory);
        let socket = directory.join("e2e.sock");
        for code in [0, 1, 2, 3] {
            let cli = scripted(&directory, &format!("exit {code}"));
            let engine = cli.start(&socket, &instance, None, &call(30_000)).unwrap();
            let waiting = call(30_000);
            while !engine.has_ended() {
                waiting.wait(POLL).expect("engine did not end");
            }
            assert_eq!(engine.exit_code(), Some(Some(code)), "warden preserved exit {code}");
        }
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn start_words_and_start_line_include_locale_when_set() {
        let directory = scratch("locale-words");
        let instance = instance(&directory);
        let socket = directory.join("e2e.sock");
        let words = start_words(&instance, Some("fr-FR"));
        assert!(words.windows(2).any(|pair| pair == ["--set", "sysprop = ro.product.locale=fr-FR"]), "{words:?}");
        assert!(start_line(&socket, &instance, Some("fr-FR")).contains("'sysprop = ro.product.locale=fr-FR'"));
        assert!(!start_words(&instance, None).iter().any(|word| word.contains("ro.product.locale")));
    }
}
