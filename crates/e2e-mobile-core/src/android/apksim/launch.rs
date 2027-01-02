//! Starting and ending the app of an instance, and what is installed there.

use super::cli::{self, Cli};
use super::secrets::Secrets;
use super::server::Server;
use super::session::{ApksimSession, FrameWatcher};
use super::{hosting, instance, libs, tree};
use crate::android::artifacts;
use crate::android::input::Drawing;
use crate::call::Call;
use crate::types::*;
use std::time::Duration;

const POLL: Duration = Duration::from_millis(8);

/// The three-word extra options of `am start` that apksim takes, each followed by a name and a value.
const EXTRAS: [&str; 19] = [
    "-e", "--es", "--ez", "--ei", "--el", "--ef", "--ed", "--esa", "--eia", "--ela", "--efa", "--eda", "--esal", "--eial", "--elal", "--efal", "--edal",
    "--eu", "--ecn",
];

fn check_extras(arguments: &[String], call: &Call) -> Outcome<()> {
    let mut rest = arguments;
    while let Some(flag) = rest.first().map(String::as_str) {
        if flag == "--esn" && rest.len() >= 2 {
            rest = &rest[2..];
        } else if EXTRAS.contains(&flag) && rest.len() >= 3 {
            rest = &rest[3..];
        } else {
            return Err(DriverFailure::unsupported(format!("{}: apksim takes no launch arguments but extras", call.label())).with_hint(
                "pass an object of extras, or write each as an `am start` extra flag such as `--es`, `--ez`, `--ei`, `--el`, `--ef`, `--ed`, or `--esa`",
            ));
        }
    }
    Ok(())
}

/// The app whose activity is in front, from `dumpsys activity activities`.
fn resumed(activities: &str) -> Option<&str> {
    let line = activities.lines().find_map(|line| line.trim().strip_prefix("mResumedActivity: ActivityRecord{"))?;
    line.split_whitespace().find_map(|word| word.split_once('/')).map(|(package, _)| package).filter(|package| instance::is_package(package))
}

/// Whether the activity in front has nothing left to do for its start.
fn is_idle(activities: &str) -> bool {
    activities.lines().any(|line| line.contains("idle=true") && line.contains("topResumed=true"))
}

/// How long an app may take to fill the window it has drawn. React Native draws it empty and puts its first screen there some
/// frames later. An app that only draws, as a game does, never says more, and is up after this all the same.
const FILLS: Duration = Duration::from_millis(1500);

/// The app answers a read of its screen on the thread that starts it, so it is asked less often than the engine.
const FILL_POLL: Duration = Duration::from_millis(32);

/// What an app is asked to show once it is up.
enum First<'a> {
    /// The activity a launcher would start.
    Entry(String),
    Link(&'a str),
}

impl ApksimSession {
    /// The app in front, or `None` when none runs.
    pub(super) fn front(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let activities = match self.control.read_text("dumpsys activity activities", call) {
            Err(failure) if failure.code == DriverErrorCode::AppNotOpen => return Ok(None),
            activities => activities?,
        };
        Ok(resumed(&activities).map(|package| self.about(package)))
    }

    fn about(&self, package: &str) -> ForegroundAppInfo {
        ForegroundAppInfo { bundle_id: package.to_owned(), name: self.app_names.get(package).cloned().flatten() }
    }

    pub(super) fn launch_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        if !params.environment.is_empty() {
            return Err(DriverFailure::unsupported(format!("{}: Android starts an app with no environment of its own; pass launch arguments", call.label())));
        }
        check_extras(&params.arguments, call)?;
        let front = if params.relaunch && params.bundle_id.is_some() { None } else { self.front(call)?.map(|front| front.bundle_id) };
        let package = params
            .bundle_id
            .clone()
            .or_else(|| front.clone().filter(|_| params.url.is_some()))
            .ok_or_else(|| DriverFailure::invalid_argument(format!("{}: no app runs in the apksim instance, so name the one to open", call.label())))?;
        let directory = self.instance.require_app(&package, call)?;
        let locale_matches = if self.engine.is_some() { self.launched_locale == self.locale } else { self.locale.is_none() };
        if !params.relaunch && locale_matches && front.as_ref() == Some(&package) {
            match &params.url {
                Some(url) => self.send_link(&package, url, &params.arguments, call)?,
                None if params.arguments.is_empty() => {}
                None => {
                    return Err(DriverFailure::unsupported(format!("{}: a running app takes no launch arguments", call.label()))
                        .with_hint("relaunch the app to start it with them"));
                }
            }
            return Ok(self.about(&package));
        }
        let cli = Cli::find(call)?;
        libs::unpack(&directory, call).map_err(|error| {
            let broken = |error| DriverFailure::engine(format!("{}: could not unpack the native libraries of {package}: {error}", call.label()));
            error.downcast::<DriverFailure>().unwrap_or_else(broken)
        })?;
        // A locale change forces a relaunch while callers omit declared launch arguments for a running app; carry them over
        // only for a locale-triggered relaunch (and across retries if that start fails, including after `setLocale(null)`),
        // never after an explicit stop.
        let locale_relaunch = !params.relaunch && ((front.as_ref() == Some(&package) && !locale_matches) || self.pending_locale_relaunch);
        let carried = if locale_relaunch && params.arguments.is_empty() {
            self.launched_arguments.as_ref().filter(|(pkg, _)| pkg == &package).map(|(_, args)| args.clone())
        } else {
            None
        };
        let ended = self.stop(call)?;
        self.pending_locale_relaunch = locale_relaunch;
        let relaunch_params = carried.map(|arguments| AppOpenParams { arguments, ..params.clone() });
        let effective = relaunch_params.as_ref().unwrap_or(params);
        self.start(&cli, &package, effective, call).map_err(|failure| if ended { failure.delivered() } else { failure })?;
        self.pending_locale_relaunch = false;
        Ok(self.about(&package))
    }

    /// Starts the app in an engine of this session's own. One that does not come up is ended again.
    fn start(&mut self, cli: &Cli, package: &str, params: &AppOpenParams, call: &Call) -> Outcome<()> {
        self.last_report = self.instance.last_report();
        // A link names the screen it opens, so only a start without one needs the activity a launcher would start.
        let first = match (&params.url, self.host(cli, package, call)?) {
            (Some(url), _) => First::Link(url),
            (None, Some(entry)) => First::Entry(entry),
            (None, None) => {
                return Err(DriverFailure::unsupported(format!("{}: {package} has no activity that starts it", call.label()))
                    .with_hint("apksim starts the activity a launcher would: give the app one with the action MAIN, or open a link it takes"));
            }
        };
        let socket = self.instance.server_socket();
        // An engine that was killed leaves its socket behind, and the next one cannot listen there.
        let _ = std::fs::remove_file(&socket);
        self.engine = Some(cli.start(&socket, &self.instance, self.locale.as_deref(), call)?);
        self.launched_locale = self.locale.clone();
        self.launched_arguments = Some((package.to_owned(), params.arguments.clone()));
        self.wait_until_up(package, &first, &params.arguments, call).map_err(|failure| {
            // An app that crashes or hits an ANR on its way up is gone for the command that asked for its screen before the engine has ended.
            let failure = if failure.code == DriverErrorCode::AppNotOpen && self.wait_ended(call).is_some() { self.crashed(package, call) } else { failure };
            self.server = None;
            self.engine = None;
            self.hosted = None;
            self.launched_locale = None;
            failure.delivered()
        })?;
        self.watcher = Some(FrameWatcher::start(self.control.clone(), self.frames.clone()));
        Ok(())
    }

    /// Makes this driver's server an instrumentation of the app, which is how it gets to run inside it, and answers with the
    /// activity the app starts with, if it has one. The server's APK names one app, so it is installed anew for another.
    fn host(&mut self, cli: &Cli, package: &str, call: &Call) -> Outcome<Option<String>> {
        if let Some((_, entry)) = self.hosted.as_ref().filter(|(hosted, _)| hosted == package) {
            return Ok(entry.clone());
        }
        let apps = match self.listed.take().filter(|apps| apps.iter().any(|app| app.info.bundle_id == package)) {
            Some(apps) => apps,
            None => cli.list(&self.instance, call)?,
        };
        self.remember_names(&apps);
        let entry = apps.iter().find(|app| app.info.bundle_id == package).and_then(|app| app.entry.clone());
        let server = apps.iter().find(|app| app.info.bundle_id == artifacts::PACKAGE);
        let is_current = |server: &&cli::App| server.version_code == u64::from(artifacts::version_code());
        let want_server_code = !self.instance.require_app(package, call).ok().is_some_and(|dir| hosting::target_has_code(&dir));
        let server_matches_code = self.instance.require_app(artifacts::PACKAGE, call).ok().is_none_or(|dir| hosting::target_has_code(&dir) == want_server_code);
        if !server.is_some_and(|server| is_current(&server) && server.target.as_deref() == Some(package) && server_matches_code) {
            // An install that is cut short may have gone through, and the server is then no longer for the app it was for.
            self.hosted = None;
            // Another version may be newer, which nothing replaces in place.
            if server.is_some_and(|server| !is_current(&server)) {
                cli.uninstall(artifacts::PACKAGE, &self.instance, call)?;
            }
            self.install_server(cli, package, call)?;
        }
        self.hosted = Some((package.to_owned(), entry.clone()));
        Ok(entry)
    }

    fn remember_names(&mut self, apps: &[cli::App]) {
        self.app_names =
            apps.iter().filter(|app| app.info.bundle_id != artifacts::PACKAGE).map(|app| (app.info.bundle_id.clone(), app.info.name.clone())).collect();
    }

    fn install_server(&self, cli: &Cli, package: &str, call: &Call) -> Outcome<()> {
        let unwritten =
            |error: &dyn std::fmt::Display| DriverFailure::engine(format!("{}: could not write the APK of the automation server: {error}", call.label()));
        let has_code = self.instance.require_app(package, call).ok().is_some_and(|directory| hosting::target_has_code(&directory));
        let apk = hosting::apk(package, has_code).ok_or_else(|| unwritten(&"its manifest is none this driver knows"))?;
        let path = self.instance.directory.join("e2e-server.apk");
        std::fs::write(&path, apk).map_err(|error| unwritten(&error))?;
        let installed = cli.install(&path.to_string_lossy(), &self.instance, call);
        let _ = std::fs::remove_file(&path);
        installed.map(drop)
    }

    fn wait_until_up(&mut self, package: &str, first: &First, extras: &[String], call: &Call) -> Outcome<()> {
        let (mut has_settings, mut is_asked) = (false, false);
        loop {
            if self.engine.as_ref().is_none_or(|engine| engine.has_ended()) {
                return Err(self.crashed(package, call));
            }
            if self.server.is_none()
                && let Some(mut server) = Server::connect(&self.instance.server_socket(), call)?
            {
                // The server answers once the app has done starting. Before that the engine starts no activity for good.
                match server.greet(call) {
                    Ok(()) => self.server = Some(server),
                    Err(failure) if failure.code == DriverErrorCode::AppNotOpen => {}
                    Err(failure) => return Err(failure),
                }
            }
            if !has_settings && self.server.is_some() && self.control.answers(call)? {
                // Before the first screen, so that a turn does not start it anew.
                self.restore_settings(call)?;
                has_settings = true;
            }
            if has_settings && !is_asked {
                // The app opens on a link alone, not on its first screen and then on the link.
                match first {
                    First::Link(url) => self.send_link(package, url, extras, call)?,
                    First::Entry(entry) => self.send_start(package, entry, extras, call)?,
                }
                is_asked = true;
            }
            if is_asked && self.is_up(package, call).unwrap_or(false) {
                return self.wait_until_filled(call);
            }
            call.wait(POLL).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout => DriverFailure::new(failure.code, format!("{}: {package} did not show its first screen in time", call.label())),
                _ => failure,
            })?;
        }
    }

    /// Waits briefly until the first screen has visible content, for `FILLS` at most. The window is already up, so a slow read
    /// or a canvas-only app returns once `FILLS` elapses instead of tearing down a running app.
    pub(super) fn wait_until_filled(&mut self, call: &Call) -> Outcome<()> {
        let Some(server) = &mut self.server else { return Ok(()) };
        let limited = call.capped(FILLS);
        match limited.until(FILLS, FILL_POLL, || match server.tree(&limited) {
            Ok(tree) => Ok(tree::has_content(&tree).then_some(())),
            Err(failure) if matches!(failure.code, DriverErrorCode::AppNotOpen | DriverErrorCode::Cancelled) => Err(failure),
            Err(failure) if failure.code == DriverErrorCode::Timeout => Ok(Some(())),
            Err(_) => Ok(None),
        }) {
            Ok(_) => Ok(()),
            Err(failure) if matches!(failure.code, DriverErrorCode::AppNotOpen | DriverErrorCode::Cancelled) => Err(failure),
            Err(_) => Ok(()),
        }
    }

    /// Asks for the app's first screen, as a launcher does.
    fn send_start(&mut self, package: &str, entry: &str, extras: &[String], call: &Call) -> Outcome<()> {
        let activity = format!("{package}/{entry}");
        let mut words = vec!["start", "-W", "-n", &activity];
        words.extend(extras.iter().map(String::as_str));
        let refused = || DriverFailure::engine(format!("{}: {package} did not start {entry}", call.label()));
        self.control.deliver(&format!("am {}", serde_json::Value::from(words)), refused, call).map(drop)
    }

    fn is_up(&self, package: &str, call: &Call) -> Outcome<bool> {
        let windows = tree::listed(&self.control.read("windows", call)?, call)?;
        Ok(windows.iter().any(|window| window.is_up(package)) && is_idle(&self.control.read_text("dumpsys activity activities", call)?))
    }

    fn crashed(&self, package: &str, call: &Call) -> DriverFailure {
        if self.instance.last_report() == self.last_report {
            let message = match self.engine.as_ref().and_then(cli::Engine::exit_code).flatten() {
                Some(2) => format!(
                    "{}: apksim could not start {package} (exit 2), such as for an unsupported ABI, a minSdk that is too high, or an option it does not know",
                    call.label()
                ),
                Some(3) => format!("{}: {package} stopped responding as it started (ANR, exit 3)", call.label()),
                Some(code) => format!("{}: apksim ended before {package} came up (exit {code}), and left no crash report", call.label()),
                None => format!("{}: apksim ended before {package} came up, and left no crash report", call.label()),
            };
            return DriverFailure::engine(message)
                .with_hint(format!("see what it says with `{}`", cli::start_line(&self.instance.server_socket(), &self.instance, self.locale.as_deref())));
        }
        let reason = self.instance.crash_reason().unwrap_or_else(|| "the report gives no reason".to_owned());
        DriverFailure::engine(format!("{}: {package} crashed as it started: {reason}", call.label()))
            .with_hint(format!("the report is {}; an app that runs on an emulator can still crash in apksim", self.instance.crash_report().display()))
    }

    fn send_link(&mut self, package: &str, url: &str, extras: &[String], call: &Call) -> Outcome<()> {
        // With no package named, a link the app does not take opens in the browser of this machine.
        let mut words = vec!["start", "-W", "-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", url, "-p", package];
        words.extend(extras.iter().map(String::as_str));
        let command = format!("am {}", serde_json::Value::from(words.clone()));
        let refused =
            || DriverFailure::engine(format!("{}: {package} has no screen that takes the link", call.label())).with_hint("check the app's intent filters");
        let answer = self.control.deliver(&command, refused, call)?;
        if answer.contains("its current task has been brought to the front") {
            // A warm link matching the launch intent only brings the task forward unless CLEAR_TOP | SINGLE_TOP delivers it.
            words.splice(2..2, ["-f", "0x24000000"]);
            let retry = self.control.deliver(&format!("am {}", serde_json::Value::from(words)), refused, call).map_err(DriverFailure::delivered)?;
            if retry.contains("its current task has been brought to the front") {
                return Err(refused().delivered());
            }
        }
        Ok(())
    }

    /// Ends the app that runs, whoever started it. True when one did. A call that is over by now leaves it running.
    pub(super) fn stop(&mut self, call: &Call) -> Outcome<bool> {
        call.check()?;
        self.watcher = None;
        let server = self.server.take();
        let own = self.engine.take().map(|engine| engine.stop(&self.instance, server, call)).is_some();
        let other = self.control.listens();
        if other {
            cli::quit(&self.instance, call)?;
        }
        self.secrets = Secrets::default();
        self.frames = None;
        self.drawing = Drawing::default();
        self.launched_locale = None;
        Ok(own || other)
    }

    pub(super) fn stop_app(&mut self, package: &str, call: &Call) -> Outcome<()> {
        if self.launched_arguments.as_ref().is_some_and(|(pkg, _)| pkg == package) {
            self.launched_arguments = None;
            self.pending_locale_relaunch = false;
        }
        let own = self.engine.as_ref().filter(|engine| !engine.has_ended()).and(self.hosted.as_ref()).map(|(hosted, _)| hosted.clone());
        let front = if let Some(hosted) = own {
            match self.front(&call.capped(cli::QUITS)) {
                Err(failure) if failure.code == DriverErrorCode::Timeout && !call.remaining().is_zero() => {
                    call.check()?;
                    Some(self.about(&hosted))
                }
                front => front?,
            }
        } else {
            self.front(call)?
        };
        // One with no activity in front is about to end, or hangs.
        if front.is_none_or(|front| front.bundle_id == package) {
            self.stop(call)?;
        }
        Ok(())
    }

    pub(super) fn install(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        if !params.path.to_ascii_lowercase().ends_with(".apk") {
            return Err(DriverFailure::invalid_argument(format!("{}: {} is no APK, which is all that apksim installs", call.label(), params.path)));
        }
        std::fs::File::open(&params.path)
            .map_err(|error| DriverFailure::invalid_argument(format!("{}: could not read {}: {error}", call.label(), params.path)))?;
        let cli = Cli::find(call)?;
        // The installer waits for a running app, and does not say so.
        let stopped = self.stop(call)?;
        // An app that is installed anew can start with another activity.
        self.hosted = None;
        self.listed = None;
        let old = params.bundle_id.as_deref().filter(|package| params.reinstall && self.instance.app(package).is_some());
        let changed = stopped || old.is_some();
        old.map_or(Ok(()), |package| cli.uninstall(package, &self.instance, call)).map_err(|failure| if stopped { failure.delivered() } else { failure })?;
        let package = cli.install(&params.path, &self.instance, call).map_err(|failure| if changed { failure.delivered() } else { failure })?;
        if params.reinstall && old.is_none() {
            self.wipe(&package, call).map_err(DriverFailure::delivered)?;
        }
        let apps = cli.list(&self.instance, call).map_err(DriverFailure::delivered)?;
        self.remember_names(&apps);
        let found = apps.iter().find(|app| app.info.bundle_id == package).map(|app| app.info.clone());
        self.listed = Some(apps);
        Ok(found.unwrap_or(InstalledAppInfo { bundle_id: package, name: None }))
    }

    pub(super) fn remove_app(&mut self, package: &str, call: &Call) -> Outcome<bool> {
        if self.instance.app(package).is_none() {
            return Ok(false);
        }
        let cli = Cli::find(call)?;
        let stopped = self.stop(call)?;
        self.hosted = None;
        self.listed = None;
        cli.uninstall(package, &self.instance, call).map(|()| true).map_err(|failure| if stopped { failure.delivered() } else { failure })
    }

    pub(super) fn installed_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        // The CLI creates the instance it is asked about.
        if !self.instance.directory.is_dir() {
            return Ok(Vec::new());
        }
        let apps = Cli::find(call)?.list(&self.instance, call)?;
        self.remember_names(&apps);
        // This driver's server is no app of the user's.
        Ok(apps.into_iter().map(|app| app.info).filter(|app| app.bundle_id != artifacts::PACKAGE).collect())
    }

    /// A call that ended while its app was stopped or installed deletes nothing.
    fn wipe(&self, package: &str, call: &Call) -> Outcome<()> {
        call.check()?;
        self.instance.clear_data(package).map_err(|error| DriverFailure::engine(format!("{}: could not clear the data of {package}: {error}", call.label())))
    }

    pub(super) fn clear_data(&mut self, package: &str, call: &Call) -> Outcome<()> {
        self.instance.require_app(package, call)?;
        self.stop_app(package, call)?;
        self.wipe(package, call).map_err(DriverFailure::delivered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::android::adb::tests::call;
    use crate::android::apksim::cli::tests::scripted;
    use crate::driver::MobileSession;

    #[test]
    fn the_server_is_installed_for_the_app_that_starts_and_only_when_it_is_not_there() {
        let directory = std::env::temp_dir().join(format!("e2e-apksim-host-{}", std::process::id()));
        let (list, log, cut) = (directory.join("list.json"), directory.join("log"), directory.join("cut"));
        let script = "echo \"$4\" >> '{log}'\ncase \"$4\" in\nlist) cat '{list}';;\ninstall) [ -e '{cut}' ] && exit 1; echo 'Success: dev.e2e.android';;\nesac";
        let script = script.replace("{log}", &log.display().to_string()).replace("{list}", &list.display().to_string());
        let cli = scripted(&directory, &script.replace("{cut}", &cut.display().to_string()));
        let instance = instance::Instance { name: "demo".into(), directory: directory.clone() };
        let mut session = ApksimSession::open(instance, AndroidCoordinates::Px, &call(5000)).unwrap();
        // What the CLI is asked for an app, with the server there in a version and for an app, or not at all. A session that
        // `forgets` has installed or removed an app since.
        let mut asked = |package: &str, server: Option<(u64, &str)>, forgets: bool| {
            let activities = serde_json::json!([{ "name": "dev.app.Main", "main": true, "launcher": true }]);
            let mut apps = vec![
                serde_json::json!({ "packageName": "dev.app", "label": "Demo App", "activities": activities }),
                serde_json::json!({ "packageName": "dev.bare" }),
            ];
            apps.extend(server.map(|(version, target)| {
                serde_json::json!({ "packageName": artifacts::PACKAGE, "label": "Helper", "versionCode": version, "instrumentations": [{ "targetPackage": target }] })
            }));
            std::fs::write(&list, serde_json::Value::from(apps).to_string()).unwrap();
            let _ = std::fs::remove_file(&log);
            if forgets {
                session.hosted = None;
            }
            let entry = session.host(&cli, package, &call(30_000)).map_err(|failure| failure.code);
            (entry, std::fs::read_to_string(&log).unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" "))
        };
        let (current, main) = (u64::from(artifacts::version_code()), || Ok(Some("dev.app.Main".to_owned())));
        assert_eq!(asked("dev.app", None, false), (main(), "list install".into()));
        assert_eq!(asked("dev.app", None, false), (main(), String::new()), "the same app again needs no look");
        assert_eq!(asked("dev.bare", Some((current, "dev.app")), false), (Ok(None), "list install".into()), "a launcher starts no activity of it");
        assert_eq!(asked("dev.app", Some((current, "dev.app")), true), (main(), "list".into()));
        assert_eq!(asked("dev.app", Some((current, "dev.other")), true), (main(), "list install".into()), "a server runs in the one app it names");
        assert_eq!(asked("dev.app", Some((current + 1, "dev.app")), true), (main(), "list uninstall install".into()), "no install replaces a newer one");

        // An install that says nothing of how it ended may have gone through, and the server then names the other app.
        std::fs::write(&cut, "").unwrap();
        assert_eq!(asked("dev.bare", Some((current, "dev.app")), false), (Err(DriverErrorCode::EngineFailure), "list install".into()));
        std::fs::remove_file(&cut).unwrap();
        assert_eq!(asked("dev.app", Some((current, "dev.bare")), false), (main(), "list install".into()), "the app it was for is looked at anew");
        assert_eq!(session.app_names.get("dev.app").and_then(|name| name.as_deref()), Some("Demo App"));
        assert!(!session.app_names.contains_key(artifacts::PACKAGE), "the automation server is not a user app");

        // A cached list from `install` is reused once by `host` when it contains the package, and ignored when it does not.
        session.hosted = None;
        session.listed = Some(vec![cli::App {
            info: InstalledAppInfo { bundle_id: "dev.other".into(), name: Some("Other".into()) },
            version_code: 1,
            entry: Some("dev.other.Main".into()),
            target: None,
        }]);
        let _ = std::fs::remove_file(&log);
        assert_eq!(session.host(&cli, "dev.app", &call(30_000)).unwrap(), Some("dev.app.Main".into()));
        assert_eq!(std::fs::read_to_string(&log).unwrap_or_default().split_whitespace().collect::<Vec<_>>(), ["list", "install"]);

        session.hosted = None;
        session.listed = Some(vec![
            cli::App {
                info: InstalledAppInfo { bundle_id: "dev.app".into(), name: Some("Cached App".into()) },
                version_code: 1,
                entry: Some("dev.app.Main".into()),
                target: None,
            },
            cli::App {
                info: InstalledAppInfo { bundle_id: artifacts::PACKAGE.into(), name: Some("Helper".into()) },
                version_code: current,
                entry: None,
                target: Some("dev.app".into()),
            },
        ]);
        let _ = std::fs::remove_file(&log);
        assert_eq!(session.host(&cli, "dev.app", &call(30_000)).unwrap(), Some("dev.app.Main".into()));
        assert_eq!(std::fs::read_to_string(&log).unwrap_or_default().trim(), "");
        assert_eq!(session.app_names.get("dev.app").and_then(|name| name.as_deref()), Some("Cached App"));
        assert!(!session.app_names.contains_key(artifacts::PACKAGE));
        assert!(session.listed.is_none());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn an_app_that_no_launcher_starts_is_started_by_a_link_and_by_nothing_else() {
        let directory = std::env::temp_dir().join(format!("e2e-apksim-bare-{}", std::process::id()));
        let (log, ran) = (directory.join("log"), directory.join("ran"));
        let server = serde_json::json!({ "packageName": artifacts::PACKAGE, "versionCode": artifacts::version_code(), "instrumentations": [{ "targetPackage": "dev.bare" }] });
        let apps = serde_json::json!([{ "packageName": "dev.bare" }, server]);
        // An engine that ends as it starts, which is as far as an app gets here. It writes down what it was started with.
        let script = "echo \"$4\" >> '{log}'\n[ \"$4\" = list ] && echo '{apps}'\n[ \"$4\" = run ] && shift 3 && printf '%s\\n' \"$@\" > '{ran}'";
        let script = script.replace("{log}", &log.display().to_string()).replace("{apps}", &apps.to_string());
        let cli = scripted(&directory, &script.replace("{ran}", &ran.display().to_string()));
        let instance = instance::Instance { name: "demo".into(), directory: directory.clone() };
        let mut session = ApksimSession::open(instance, AndroidCoordinates::Px, &call(5000)).unwrap();
        session.locale = Some("fr-FR".into());
        let mut started = |url: Option<&str>| {
            let url = url.map(str::to_owned);
            let params = AppOpenParams { bundle_id: Some("dev.bare".into()), url, relaunch: true, arguments: Vec::new(), environment: Default::default() };
            let _ = std::fs::remove_file(&log);
            let failure = session.start(&cli, "dev.bare", &params, &call(30_000)).unwrap_err();
            ((failure.code, std::fs::read_to_string(&log).unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ")), failure.hint)
        };
        assert_eq!(started(None).0, (DriverErrorCode::UnsupportedCapability, "list".into()), "no engine starts for no screen");
        let (ended, hint) = started(Some("bare://item"));
        assert_eq!(ended, (DriverErrorCode::EngineFailure, "run".into()), "a link names its own screen");
        let (ran, hint) = (std::fs::read_to_string(&ran).unwrap(), hint.unwrap_or_default());
        assert!(ran.lines().any(|word| word == "sysprop = ro.product.locale=fr-FR"), "locale sysprop passed to engine: {ran:?}");
        assert!(ran.lines().all(|word| hint.contains(word)), "the engine that ended was started with {ran:?}, and the hint is: {hint}");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_launch_takes_whole_extras_and_nothing_else() {
        let call = Call::new("openApp", Duration::from_secs(5), crate::call::CancelToken::default());
        let check = |words: &[&str]| check_extras(&words.iter().map(|word| (*word).to_owned()).collect::<Vec<_>>(), &call).map_err(|failure| failure.code);
        assert_eq!(
            check(&[
                "--es",
                "mode",
                "--fresh",
                "--ez",
                "on",
                "true",
                "--el",
                "userId",
                "5000000000",
                "--esa",
                "flags",
                "a,b",
                "--esal",
                "tags",
                "x,y",
                "--ed",
                "rate",
                "1.5",
                "--esn",
                "empty",
            ]),
            Ok(())
        );
        for words in [&["--fresh"][..], &["--es", "mode"], &["--esn"], &["--es", "mode", "a", "--instance", "other", "b"]] {
            assert_eq!(check(words), Err(DriverErrorCode::UnsupportedCapability), "{words:?}");
        }
    }

    #[test]
    fn an_app_is_up_once_its_window_is_drawn_and_its_activity_idles() {
        let call = Call::new("openApp", Duration::from_secs(5), crate::call::CancelToken::default());
        let activities = include_str!("fixtures/comp-dumpsys_activity_activities.reply");
        assert_eq!(resumed(activities), Some("dev.e2e.examples.compose"));
        assert!(is_idle(activities) && !is_idle(&activities.replace("idle=true", "idle=false")));
        let (_, windows) = include_str!("fixtures/comp-windows.reply").split_once('\n').unwrap();
        let is_up = |answer: &str, package| tree::listed(answer.as_bytes(), &call).unwrap().iter().any(|window| window.is_up(package));
        assert!(is_up(windows, "dev.e2e.examples.compose") && !is_up(windows, "dev.e2e.examples"));
        assert!(!is_up(&windows.replace("\"drawsFinished\": 1", "\"drawsFinished\": 0"), "dev.e2e.examples.compose"));
    }

    #[test]
    fn start_failures_and_anrs_report_the_engines_exit_code() {
        let directory = std::env::temp_dir().join(format!("e2e-apksim-exit-{}", std::process::id()));
        let server = serde_json::json!({ "packageName": artifacts::PACKAGE, "versionCode": artifacts::version_code(), "instrumentations": [{ "targetPackage": "dev.bare" }] });
        let apps = serde_json::json!([{ "packageName": "dev.bare" }, server]);
        let instance = instance::Instance { name: "demo".into(), directory: directory.clone() };
        let socket = instance.server_socket();
        let params = AppOpenParams {
            bundle_id: Some("dev.bare".into()),
            url: Some("bare://item".into()),
            relaunch: true,
            arguments: Vec::new(),
            environment: Default::default(),
        };

        for (code, expected) in [(2, "could not start dev.bare (exit 2)"), (3, "stopped responding as it started (ANR, exit 3)")] {
            let script = format!("[ \"$4\" = list ] && echo '{apps}' && exit 0\nexit {code}");
            let cli = scripted(&directory, &script);
            let mut session =
                ApksimSession::open(instance::Instance { name: "demo".into(), directory: directory.clone() }, AndroidCoordinates::Px, &call(5000)).unwrap();
            let failure = session.start(&cli, "dev.bare", &params, &call(30_000)).unwrap_err();
            assert!(failure.message.contains(expected), "code {code}: {}", failure.message);
        }

        // Mid-session exit codes with no crash report explain ANR (3) and crash (1), and stay neutral on clean exit (0).
        let _ = instance;
        for (code, expected) in [(3, Some("stopped responding (ANR)")), (1, Some("it crashed (exit 1)")), (0, None)] {
            let cli = scripted(&directory, &format!("exit {code}"));
            let mut session =
                ApksimSession::open(instance::Instance { name: "demo".into(), directory: directory.clone() }, AndroidCoordinates::Px, &call(5000)).unwrap();
            let engine = cli.start(&socket, &session.instance, None, &call(30_000)).unwrap();
            let waiting = call(30_000);
            while !engine.has_ended() {
                waiting.wait(POLL).expect("engine did not end");
            }
            session.engine = Some(engine);
            let failure = session.snapshot(&SnapshotParams { interactive_only: false }, &call(5000)).unwrap_err();
            assert_eq!(failure.code, DriverErrorCode::AppNotOpen);
            match expected {
                Some(text) => assert!(failure.message.contains(text), "code {code}: {}", failure.message),
                None => assert!(!failure.message.contains("crashed") && !failure.message.contains("ANR"), "code 0: {}", failure.message),
            }
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
}
