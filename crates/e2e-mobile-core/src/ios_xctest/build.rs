//! The runner's own build: made once for each Xcode, version of the runner, and signature, and kept in the home folder.
//!
//! The driver carries the runner's sources, since an npm package holds the compiled driver alone.

use super::signing::{Profile, Signing, explain, runner_id};
use super::tool;
use crate::call::Call;
use crate::types::{DriverFailure, Outcome};
use plist::{Dictionary, Value};
use sha2::{Digest, Sha256};
use std::fs::{DirEntry, File, Metadata, TryLockError};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

/// The start of the runner's bundle ids on a simulator, which needs no signature.
const SIMULATOR_PREFIX: &str = "dev.e2e.mobile";
const TARGET: &str = "E2EMobileRunner";
const PLAN: &str = "runner.xctestrun";
const PLATFORMS: [&str; 2] = ["iphoneos", "iphonesimulator"];
/// How many builds of each platform stay. Each change of the sources, the Xcode, or the signature makes another one.
const KEPT: usize = 5;

macro_rules! sources {
    ($($path:literal),* $(,)?) => {
        [$(($path, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/ios-runner/", $path)).as_slice())),*]
    };
}

const SOURCES: [(&str, &[u8]); 11] = sources![
    "E2EMobileRunner.xcodeproj/project.pbxproj",
    "E2EMobileRunner.xcodeproj/xcshareddata/xcschemes/E2EMobileRunner.xcscheme",
    "Host/HostApp.swift",
    "Runner/Device.swift",
    "Runner/Identity.h",
    "Runner/Pending.h",
    "Runner/Private.h",
    "Runner/Private.m",
    "Runner/Recorder.swift",
    "Runner/Runner.swift",
    "Runner/Server.swift",
];

/// A built runner.
#[derive(Clone, Debug)]
pub struct Artifact {
    /// What it was built from, and for.
    pub key: String,
    dir: PathBuf,
    phone: bool,
    pub bundle_id: String,
}

fn failed(what: &str, path: &Path) -> impl Fn(std::io::Error) -> DriverFailure {
    let place = format!("{what} {}", path.display());
    move |error| DriverFailure::engine(format!("{place}: {error}"))
}

/// Makes a folder that only its owner reads: a session's token is inside.
pub fn private_dir(path: &Path) -> Outcome<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(failed("cannot create", path))
}

/// Where the content of `path` is written until all of it is there: beside it, under a short name no other write has, so
/// two files are never written into one and a name as long as the disk allows still gets its file.
pub fn scratch(path: &Path) -> PathBuf {
    static WRITES: AtomicU64 = AtomicU64::new(0);
    path.with_file_name(format!("e2e-{}-{}.partial", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)))
}

/// Writes a file that only its owner reads, whole or not at all.
pub fn private_file(path: &Path, content: &[u8]) -> Outcome<()> {
    let failed = failed("cannot write", path);
    let (scratch, mut file) = loop {
        let scratch = scratch(path);
        match File::options().write(true).create_new(true).mode(0o600).open(&scratch) {
            Ok(file) => break (scratch, file),
            // A process that was killed left it, and the system gives its id to another one.
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(failed(error)),
        }
    };
    let written = file.write_all(content).and_then(|()| std::fs::rename(&scratch, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&scratch);
    }
    written.map_err(failed)
}

/// Names a build by everything that changes it.
fn key(xcode: &str, signing: Option<&Signing>, sources: &[(&str, &[u8])]) -> String {
    let mut hash = Sha256::new();
    let mut field = |bytes: &[u8]| {
        // Its length keeps one field from running into the next.
        hash.update((bytes.len() as u64).to_be_bytes());
        hash.update(bytes);
    };
    field(xcode.as_bytes());
    match signing {
        Some(signing) => [signing.team.as_str(), &signing.bundle_prefix].iter().for_each(|part| field(part.as_bytes())),
        None => field(b"simulator"),
    }
    for (path, content) in sources {
        field(path.as_bytes());
        field(content);
    }
    let [phone, simulator] = PLATFORMS;
    let platform = if signing.is_some() { phone } else { simulator };
    format!("{platform}-{}", hash.finalize().iter().take(10).map(|byte| format!("{byte:02x}")).collect::<String>())
}

/// The name of the build this machine needs now, which tells whether a runner that is up came from it.
pub fn current_key(signing: Option<&Signing>) -> Outcome<String> {
    let (_, build) = tool::xcode_version()?;
    Ok(key(&format!("{build} {}", tool::developer_dir().display()), signing, &SOURCES))
}

impl Artifact {
    fn at(cache: &Path, key: String, signing: Option<&Signing>) -> Self {
        let prefix = signing.map_or(SIMULATOR_PREFIX, |signing| &signing.bundle_prefix);
        Self { dir: cache.join(&key), key, phone: signing.is_some(), bundle_id: runner_id(prefix) }
    }

    /// The app that hosts the runner.
    pub fn app(&self) -> PathBuf {
        self.dir.join(if self.phone { "Release-iphoneos" } else { "Release-iphonesimulator" }).join(format!("{TARGET}-Runner.app"))
    }

    /// Held by the one process that builds it.
    fn turn(&self) -> PathBuf {
        self.dir.with_extension("lock")
    }

    fn installs(&self) -> PathBuf {
        self.dir.with_extension("installs.lock")
    }

    /// Keeps the build where it is, together with others that install it, until the file is dropped.
    fn keep(&self, call: &Call) -> Outcome<File> {
        lock_as(&self.installs(), File::try_lock_shared, call)
    }

    /// Puts new products in the place of the build, once nobody installs that one any more.
    fn replace(&self, products: &Path, call: &Call) -> Outcome<()> {
        let _alone = lock(&self.installs(), call)?;
        // A build that expired is in the way. A runner that still runs from it keeps its open files.
        let old = self.dir.with_extension("old");
        let _ = std::fs::remove_dir_all(&old);
        let _ = std::fs::rename(&self.dir, &old);
        std::fs::rename(products, &self.dir).map_err(failed("cannot move the build to", &self.dir))?;
        let _ = std::fs::remove_dir_all(&old);
        Ok(())
    }

    fn plan(&self) -> PathBuf {
        self.dir.join(PLAN)
    }

    pub fn profile(&self) -> Option<Profile> {
        Profile::read(&self.app().join("embedded.mobileprovision"))
    }

    /// Whether the build is there, and a phone would still run it.
    fn is_usable(&self, udid: Option<&str>) -> bool {
        let signed = || self.profile().is_some_and(|profile| !profile.has_expired() && udid.is_none_or(|udid| profile.covers_device(udid)));
        self.plan().exists() && (!self.phone || signed())
    }

    /// A copy of the test plan that carries one session's environment.
    pub fn session_plan(&self, udid: &str, environment: &[(&str, String)]) -> Outcome<PathBuf> {
        let mut plan = Value::from_file(self.plan()).map_err(|error| DriverFailure::engine(format!("the runner's test plan could not be read: {error}")))?;
        patch(&mut plan, environment)?;
        // It stays beside the products, since `__TESTROOT__` in it means its own folder.
        let path = self.dir.join(format!("session-{udid}.xctestrun"));
        private_file(&path, &xml(&plan)?)?;
        Ok(path)
    }
}

fn xml(plan: &Value) -> Outcome<Vec<u8>> {
    let mut bytes = Vec::new();
    plan.to_writer_xml(&mut bytes).map_err(|error| DriverFailure::engine(format!("the runner's test plan could not be written: {error}")))?;
    Ok(bytes)
}

/// Turns off what Xcode adds to a test run and a server has no use for: a screen recording that runs all along, its
/// attachments and diagnostics, and libraries that watch the app for slow code. Sets the runner's environment.
fn patch(plan: &mut Value, environment: &[(&str, String)]) -> Outcome<()> {
    let test = plan.as_dictionary_mut().and_then(|plan| plan.get_mut(TARGET)?.as_dictionary_mut());
    let test = test.ok_or_else(|| DriverFailure::engine(format!("the runner's test plan has no {TARGET}")))?;
    for (name, value) in [("PreferredScreenCaptureFormat", "screenshots"), ("SystemAttachmentLifetime", "keepNever"), ("UserAttachmentLifetime", "keepNever")] {
        test.insert(name.into(), value.into());
    }
    test.insert("DiagnosticCollectionPolicy".into(), 0.into());
    test.remove("UITargetAppPerformanceAntipatternCheckerEnabled");
    test.remove("ProcessNamesForCrashReportCollection");
    if !test.contains_key("EnvironmentVariables") {
        test.insert("EnvironmentVariables".into(), Dictionary::new().into());
    }
    for place in ["EnvironmentVariables", "TestingEnvironmentVariables"] {
        let Some(variables) = test.get_mut(place).and_then(Value::as_dictionary_mut) else { continue };
        // Xcode 27 inserts libRPAC.dylib here, which slows down every call into the app.
        let kept = variables
            .get("DYLD_INSERT_LIBRARIES")
            .and_then(Value::as_string)
            .map(|libraries| libraries.split(':').filter(|library| !library.is_empty() && !library.ends_with("libRPAC.dylib")).collect::<Vec<_>>().join(":"));
        match kept {
            Some(kept) if kept.is_empty() => drop(variables.remove("DYLD_INSERT_LIBRARIES")),
            Some(kept) => drop(variables.insert("DYLD_INSERT_LIBRARIES".into(), kept.into())),
            None => {}
        }
    }
    if let Some(variables) = test.get_mut("EnvironmentVariables").and_then(Value::as_dictionary_mut) {
        for (name, value) in environment {
            variables.insert((*name).into(), value.as_str().into());
        }
    }
    Ok(())
}

/// The runner, built first when it is not there. One process builds while the others that need the same build wait. No
/// other build takes its place until the file is dropped, so keep that until the runner is installed.
pub fn ensure(cache: &Path, key: String, signing: Option<&Signing>, udid: Option<&str>, call: &Call) -> Outcome<(Artifact, File)> {
    let found = find_or_build(cache, key, signing, udid, call)?;
    prune(cache, &found.0.key, call);
    Ok(found)
}

fn find_or_build(cache: &Path, key: String, signing: Option<&Signing>, udid: Option<&str>, call: &Call) -> Outcome<(Artifact, File)> {
    let artifact = Artifact::at(cache, key, signing);
    private_dir(cache)?;
    let installing = artifact.keep(call)?;
    if artifact.is_usable(udid) {
        return Ok((artifact, installing));
    }
    drop(installing);
    let _turn = lock(&artifact.turn(), call)?;
    let installing = artifact.keep(call)?;
    if artifact.is_usable(udid) {
        return Ok((artifact, installing));
    }
    drop(installing);
    let scratch = cache.join(format!("{}.partial", artifact.key));
    // What an earlier build left when its process was killed.
    let _ = std::fs::remove_dir_all(&scratch);
    let built = build(&artifact, &scratch, signing, udid, call);
    let _ = std::fs::remove_dir_all(&scratch);
    built?;
    let installing = artifact.keep(call)?;
    if !artifact.is_usable(udid) {
        let team = signing.map(|signing| signing.team.as_str()).unwrap_or_default();
        return Err(DriverFailure::invalid_config(format!(
            "the runner is built, and the profile that signs it does not include this device or has expired (team {team})"
        ))
        .with_hint(
            "register the device at developer.apple.com and refresh the profile in Xcode, or set E2E_IOS_ALLOW_PROVISIONING_UPDATES=1 to let Xcode do both",
        ));
    }
    Ok((artifact, installing))
}

/// Removes all but the newest builds of each platform. One that cannot be removed now stays for a later prune.
fn prune(cache: &Path, current: &str, call: &Call) {
    let Ok(entries) = std::fs::read_dir(cache) else { return };
    let builds: Vec<_> = entries.flatten().filter_map(|entry| Some((build_age(&entry)?, entry.file_name().into_string().ok()?))).collect();
    for platform in PLATFORMS {
        let mut own: Vec<_> = builds.iter().filter(|(_, key)| is_build_of(platform, key)).collect();
        own.sort_by(|one, other| other.cmp(one));
        for (_, key) in own.into_iter().skip(KEPT).filter(|(_, key)| key != current) {
            if call.check().is_err() {
                return;
            }
            remove_unused(cache, key);
        }
    }
}

/// Whether a build has its plan, and when it was made or last started on a phone, which writes a plan into it. One with no
/// plan is what a killed prune left.
fn build_age(entry: &DirEntry) -> Option<(bool, SystemTime)> {
    let about = entry.metadata().ok().filter(Metadata::is_dir)?;
    Some((entry.path().join(PLAN).exists(), about.modified().ok()?))
}

fn is_build_of(platform: &str, name: &str) -> bool {
    let hash = name.strip_prefix(platform).and_then(|rest| rest.strip_prefix('-'));
    hash.is_some_and(|hash| hash.len() == 20 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// Removes a build that nobody makes, installs, or runs.
fn remove_unused(cache: &Path, key: &str) {
    let build = Artifact::at(cache, key.to_owned(), None);
    let alone = |path: &Path| lock_file(path).ok().filter(|file| file.try_lock().is_ok());
    let Some(_turn) = alone(&build.turn()) else { return };
    let Some(_installs) = alone(&build.installs()) else { return };
    // Only now: a session is saved before its build is let go.
    if !running_builds(cache).is_ok_and(|running| running.iter().all(|used| used != key)) {
        return;
    }
    if !std::fs::symlink_metadata(&build.dir).is_ok_and(|meta| meta.is_dir()) {
        return;
    }
    let plan = build.plan();
    if std::fs::symlink_metadata(&plan).is_ok_and(|meta| !meta.is_file()) {
        return;
    }
    // With no plan, what is left of it when this process is killed is never taken for a build.
    let unplanned = std::fs::remove_file(&plan);
    if unplanned.map_or_else(|error| error.kind() == ErrorKind::NotFound, |()| true) {
        let _ = std::fs::remove_dir_all(&build.dir);
    }
    // Its lock files stay. Another process may have one open, and would lock it while a third locks a new one.
}

/// The builds that the last runner of each device came from.
fn running_builds(cache: &Path) -> std::io::Result<Vec<String>> {
    let sessions = match std::fs::read_dir(cache.join("sessions")) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        sessions => sessions?,
    };
    let mut keys = Vec::new();
    for entry in sessions {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "json") {
            let mut bytes = Vec::new();
            let mut file = File::options().read(true).custom_flags(libc::O_NOFOLLOW).open(&path)?;
            std::io::Read::read_to_end(&mut file, &mut bytes)?;
            let saved = serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default();
            keys.extend(saved["key"].as_str().map(str::to_owned));
        }
    }
    Ok(keys)
}

/// A lock that every process on the machine shares, and that the system releases when its holder ends.
pub fn lock(path: &Path, call: &Call) -> Outcome<File> {
    lock_as(path, File::try_lock, call)
}

fn lock_file(path: &Path) -> Outcome<File> {
    File::options().create(true).truncate(false).write(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(path).map_err(failed("cannot open", path))
}

fn lock_as(path: &Path, try_lock: fn(&File) -> Result<(), TryLockError>, call: &Call) -> Outcome<File> {
    let file = lock_file(path)?;
    loop {
        match try_lock(&file) {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) => call.wait(Duration::from_millis(50))?,
            Err(TryLockError::Error(error)) => return Err(failed("cannot lock", path)(error)),
        }
    }
}

fn arguments(project: &Path, output: &Path, signing: Option<&Signing>, udid: Option<&str>) -> Vec<String> {
    let mut arguments: Vec<String> = ["build-for-testing", "-quiet", "-scheme", TARGET, "-project"].map(Into::into).into();
    arguments.extend([project.display().to_string(), "-derivedDataPath".into(), output.display().to_string()]);
    // The user's Xcode may put products in a folder of its own, and then not in the one above.
    arguments.push("-IDEBuildLocationStyle=Unique".into());
    // Xcode registers only the phone it builds for.
    let registers = udid.filter(|_| signing.is_some_and(|signing| signing.update_profiles));
    let platform = registers.map_or_else(
        || if signing.is_some() { "generic/platform=iOS".to_owned() } else { "generic/platform=iOS Simulator".to_owned() },
        |udid| format!("id={udid}"),
    );
    arguments.extend(["-destination".into(), platform]);
    if registers.is_some() {
        arguments.extend(["-destination-timeout", "20", "-allowProvisioningDeviceRegistration"].map(Into::into));
    }
    arguments.extend(["COMPILER_INDEX_STORE_ENABLE=NO", "DEBUG_INFORMATION_FORMAT=dwarf"].map(Into::into));
    // A simulator runs on this Mac, whose chip may not be an iPhone's.
    let chip = if signing.is_none() && std::env::consts::ARCH == "x86_64" { "x86_64" } else { "arm64" };
    arguments.extend([format!("ARCHS={chip}"), "ONLY_ACTIVE_ARCH=NO".into()]);
    if let Some(Signing { team, bundle_prefix, update_profiles }) = signing {
        arguments.extend([format!("DEVELOPMENT_TEAM={team}"), "CODE_SIGN_STYLE=Automatic".into(), format!("E2E_BUNDLE_PREFIX={bundle_prefix}")]);
        if *update_profiles {
            arguments.push("-allowProvisioningUpdates".into());
        }
    }
    arguments
}

fn build(artifact: &Artifact, scratch: &Path, signing: Option<&Signing>, udid: Option<&str>, call: &Call) -> Outcome<()> {
    let project = scratch.join("source");
    for (path, content) in SOURCES {
        let path = project.join(path);
        std::fs::create_dir_all(path.parent().unwrap_or(&project)).and_then(|()| std::fs::write(&path, content)).map_err(failed("cannot write", &path))?;
    }
    let output = scratch.join("output");
    let mut xcodebuild: Command = tool::xcode_tool("xcodebuild")?;
    let ran = tool::run(xcodebuild.args(arguments(&project.join(format!("{TARGET}.xcodeproj")), &output, signing, udid)), call)?;
    let products = output.join("Build/Products");
    let plan = std::fs::read_dir(&products)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().is_some_and(|extension| extension == "xctestrun"));
    let Some(plan) = plan.filter(|_| ran.ok) else {
        let log = format!("{}\n{}", String::from_utf8_lossy(&ran.stdout), ran.stderr);
        if let Some(explained) = signing.and_then(|signing| explain(&log, signing)) {
            return Err(explained);
        }
        let errors: Vec<&str> = log.lines().filter(|line| line.contains("error:")).take(6).collect();
        let shown = if errors.is_empty() { tool::tail(&log, 8) } else { errors.join("\n") };
        return Err(DriverFailure::engine(format!("Xcode could not build the XCTest runner:\n{shown}")));
    };
    std::fs::rename(&plan, products.join(PLAN)).map_err(failed("cannot move", &plan))?;
    artifact.replace(&products, call)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(dir: &Path, root: &Path, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let (path, name) = (entry.path(), entry.file_name());
            if ["xcuserdata", "project.xcworkspace", ".DS_Store"].iter().any(|own| name == *own) {
                continue;
            }
            if path.is_dir() { files(&path, root, found) } else { found.push(path.strip_prefix(root).unwrap().to_string_lossy().into_owned()) }
        }
    }

    #[test]
    fn the_driver_carries_every_source_of_the_runner() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("ios-runner");
        let mut found = Vec::new();
        files(&root, &root, &mut found);
        found.sort();
        assert_eq!(found, SOURCES.map(|(path, _)| path));
    }

    #[test]
    fn a_file_is_written_around_what_a_killed_process_left() {
        let dir = std::env::temp_dir().join(format!("e2e-private-{}", std::process::id()));
        private_dir(&dir).unwrap();
        let path = dir.join("saved.json");
        let next = scratch(&path).file_name().unwrap().to_string_lossy().trim_end_matches(".partial").rsplit('-').next().unwrap().parse::<u64>().unwrap() + 1;
        // Other tests write files too, and take some of the names.
        let left: Vec<_> = (next..next + 200).map(|write| dir.join(format!("e2e-{}-{write}.partial", std::process::id()))).collect();
        left.iter().for_each(|left| std::fs::write(left, "left").unwrap());
        private_file(&path, b"saved").unwrap();
        let (saved, kept) = (std::fs::read(&path).unwrap(), left.iter().all(|left| std::fs::read(left).is_ok_and(|content| content == b"left")));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(saved == b"saved" && kept);
    }

    #[test]
    fn a_new_build_waits_for_the_installs_of_the_one_it_replaces() {
        let cache = std::env::temp_dir().join(format!("e2e-build-{}", std::process::id()));
        let artifact = Artifact::at(&cache, "iphoneos-1".into(), None);
        let products = cache.join("products");
        for (dir, content) in [(&artifact.dir, "old"), (&products, "new")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("runner.xctestrun"), content).unwrap();
        }
        let call = Call::new("boot", Duration::from_secs(60), crate::call::CancelToken::default());
        let installs = [artifact.keep(&call).unwrap(), artifact.keep(&call).unwrap()];
        std::thread::scope(|scope| {
            let (done, replaced) = std::sync::mpsc::channel();
            let (artifact, products, call) = (&artifact, &products, &call);
            scope.spawn(move || done.send(artifact.replace(products, call)));
            for install in installs {
                assert!(replaced.recv_timeout(Duration::from_millis(100)).is_err(), "it was replaced while a phone installed it");
                assert_eq!(std::fs::read_to_string(artifact.plan()).unwrap(), "old");
                drop(install);
            }
            replaced.recv().unwrap().unwrap();
        });
        assert_eq!(std::fs::read_to_string(artifact.plan()).unwrap(), "new");
        std::fs::remove_dir_all(&cache).unwrap();
    }

    /// APFS lists it before the plan, so what removes a build without a look at the plan removes this first.
    const TESTS: &str = "Runner.xctest";

    /// A cache that is removed with its test.
    struct Cache(PathBuf);

    impl Cache {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("e2e-prune-{name}-{}", std::process::id()));
            private_dir(&root.join("sessions")).unwrap();
            Self(root)
        }

        /// Adds a build last used `age` minutes ago.
        fn add(&self, platform: &str, age: u64) -> String {
            let key = format!("{platform}-{age:020x}");
            std::fs::create_dir_all(self.0.join(&key).join(TESTS)).unwrap();
            std::fs::write(self.0.join(&key).join(TESTS).join("code"), "code").unwrap();
            std::fs::write(self.0.join(&key).join("runner.xctestrun"), "plan").unwrap();
            let used = std::time::SystemTime::now() - Duration::from_secs(age * 60);
            File::open(self.0.join(&key)).unwrap().set_modified(used).unwrap();
            key
        }

        /// Takes a build that is there, as every start of a runner does.
        fn ensure(&self, key: &str) {
            let call = Call::new("openSession", Duration::from_secs(60), crate::call::CancelToken::default());
            assert_eq!(ensure(&self.0, key.into(), None, None, &call).unwrap().0.key, key);
        }

        fn is_whole(&self, key: &str) -> bool {
            let build = self.0.join(key);
            build.join("runner.xctestrun").exists() && build.join(TESTS).join("code").exists()
        }
    }

    impl Drop for Cache {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_newest_builds_of_each_platform_stay_and_so_does_the_one_in_use() {
        let cache = Cache::new("newest");
        let [phone, simulator] = ["iphoneos", "iphonesimulator"].map(|platform| (1..=8).map(|age| cache.add(platform, age)).collect::<Vec<_>>());
        for other in ["iphoneos-mine", "notes"] {
            std::fs::create_dir(cache.0.join(other)).unwrap();
        }
        // A prune that was killed left it with no plan, and it takes the place of no build.
        std::fs::remove_file(cache.0.join(&phone[0]).join("runner.xctestrun")).unwrap();
        cache.ensure(&simulator[7]);
        let kept = |keys: &[String]| keys.iter().map(|key| cache.0.join(key).exists()).collect::<Vec<_>>();
        assert_eq!(kept(&phone), [false, true, true, true, true, true, false, false]);
        assert_eq!(kept(&simulator), [true, true, true, true, true, false, false, true]);
        assert!(cache.is_whole(&simulator[7]) && ["iphoneos-mine", "notes", "sessions"].iter().all(|other| cache.0.join(other).exists()));
    }

    #[test]
    fn a_build_that_another_worker_or_a_runner_uses_stays() {
        let cache = Cache::new("used");
        let keys: Vec<_> = (1..=10).map(|age| cache.add("iphoneos", age)).collect();
        let (installed, built, runs, unused) = (&keys[6], &keys[7], &keys[8], &keys[9]);
        let call = Call::new("openSession", Duration::from_secs(60), crate::call::CancelToken::default());
        let installing = Artifact::at(&cache.0, installed.clone(), None).keep(&call).unwrap();
        let building = lock(&cache.0.join(format!("{built}.lock")), &call).unwrap();
        let sessions = cache.0.join("sessions");
        std::fs::write(sessions.join("PHONE.json"), format!(r#"{{"key":"{runs}","port":1}}"#)).unwrap();
        std::fs::write(sessions.join("OTHER.json"), "cut of").unwrap();
        cache.ensure(&keys[0]);
        assert!([installed, built, runs].iter().all(|key| cache.is_whole(key)));
        assert!(!cache.0.join(unused).exists());
        drop((installing, building));
        cache.ensure(&keys[0]);
        assert_eq!([installed, built, runs].map(|key| cache.0.join(key).exists()), [false, false, true]);
    }

    #[test]
    fn a_build_that_cannot_be_removed_fails_no_session_and_stays_whole() {
        use std::os::unix::fs::PermissionsExt;
        let cache = Cache::new("denied");
        let keys: Vec<_> = (1..=7).map(|age| cache.add("iphoneos", age)).collect();
        let allow = |mode| std::fs::set_permissions(cache.0.join(&keys[5]), std::fs::Permissions::from_mode(mode)).unwrap();
        std::fs::remove_dir(cache.0.join("sessions")).unwrap();
        allow(0o500);
        cache.ensure(&keys[0]);
        allow(0o700);
        assert!(cache.is_whole(&keys[5]) && !cache.0.join(&keys[6]).exists());
    }

    /// Runs a program that has a part of the runner in it which needs no XCTest.
    fn run_on_this_mac(source: &str) {
        let own = Path::new(env!("CARGO_MANIFEST_DIR"));
        let program = std::env::temp_dir().join(format!("e2e-{source}-{}", std::process::id()));
        let mut clang = Command::new("/usr/bin/clang");
        clang
            .args(["-fobjc-arc", "-fblocks", "-Wall", "-Werror", "-Wno-unused-parameter", "-framework", "Foundation", "-I"])
            .arg(own.join("ios-runner/Runner"));
        let compiled = clang.arg(own.join("src/ios_xctest").join(source)).arg("-o").arg(&program).output().unwrap();
        assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));
        let ran = Command::new(&program).output().unwrap();
        let _ = std::fs::remove_file(&program);
        assert!(ran.status.success(), "{}", String::from_utf8_lossy(&ran.stderr));
    }

    #[test]
    fn an_event_that_raises_or_never_ends_holds_up_no_later_one() {
        run_on_this_mac("pending_test.m");
    }

    #[test]
    fn an_element_that_gives_no_number_or_text_has_no_address() {
        run_on_this_mac("identity_test.m");
    }

    #[test]
    fn every_write_gets_a_short_name_of_its_own_beside_the_file() {
        let longest = format!("/tmp/{}.mp4", "a".repeat(251));
        let film = scratch(Path::new(&longest));
        assert_eq!(film.parent(), Some(Path::new("/tmp")));
        assert!(film.file_name().unwrap().len() < 64);
        assert_ne!(film, scratch(Path::new(&longest)));
    }

    #[test]
    fn a_build_is_named_by_everything_that_changes_it() {
        let team = |team: &str, prefix: &str, update| Signing { team: team.into(), bundle_prefix: prefix.into(), update_profiles: update };
        let source: [(&str, &[u8]); 1] = [("a", b"b")];
        let base = key("27A1", None, &source);
        assert!(base.starts_with("iphonesimulator-") && base.len() == "iphonesimulator-".len() + 20);
        assert_eq!(base, key("27A1", None, &source));
        let mine = team("AAAAAAAAAA", "dev.e2e.a", false);
        let all = [
            base,
            key("27A2", None, &source),
            key("27A1", None, &[("ab", b"")]),
            key("27A1", Some(&mine), &source),
            key("27A1", Some(&team("BBBBBBBBBB", "dev.e2e.a", false)), &source),
            key("27A1", Some(&team("AAAAAAAAAA", "dev.e2e.b", false)), &source),
        ];
        assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), all.len());
        // It says how to get a profile, and the build is the same.
        assert_eq!(key("27A1", Some(&team("AAAAAAAAAA", "dev.e2e.a", true)), &source), all[3]);
    }

    #[test]
    fn xcode_changes_the_apple_account_only_when_told_to() {
        let built = |update_profiles| {
            let signing = Signing { team: "AAAAAAAAAA".into(), bundle_prefix: "dev.e2e.a".into(), update_profiles };
            arguments(Path::new("/p"), Path::new("/o"), Some(&signing), Some("00008150-001A2B3C4D5E6F70"))
        };
        let to = |arguments: &[String]| arguments[arguments.iter().position(|argument| argument == "-destination").unwrap() + 1].clone();
        assert!(!built(false).iter().any(|argument| argument.contains("rovisioning")));
        assert_eq!(to(&built(false)), "generic/platform=iOS");
        assert!(["-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration"].iter().all(|flag| built(true).iter().any(|argument| argument == flag)));
        assert_eq!(to(&built(true)), "id=00008150-001A2B3C4D5E6F70", "Xcode registers no phone for a generic build");
        assert!(built(false).contains(&"E2E_BUNDLE_PREFIX=dev.e2e.a".into()));
    }

    /// Xcode takes the setting only with its `=`.
    #[test]
    fn the_products_go_where_the_driver_looks_whatever_xcode_is_set_to() {
        assert!(arguments(Path::new("/p"), Path::new("/o"), None, None).contains(&"-IDEBuildLocationStyle=Unique".into()));
    }

    #[test]
    fn a_test_plan_loses_what_xcode_adds_and_gets_the_session() {
        let plan = r#"<?xml version="1.0"?><plist version="1.0"><dict><key>E2EMobileRunner</key><dict>
            <key>PreferredScreenCaptureFormat</key><string>screenRecording</string>
            <key>UITargetAppPerformanceAntipatternCheckerEnabled</key><true/>
            <key>TestBundlePath</key><string>__TESTHOST__/PlugIns/E2EMobileRunner.xctest</string>
            <key>EnvironmentVariables</key><dict><key>DYLD_INSERT_LIBRARIES</key><string>/usr/lib/libRPAC.dylib</string><key>OS_ACTIVITY_DT_MODE</key><string>YES</string></dict>
            <key>TestingEnvironmentVariables</key><dict><key>DYLD_INSERT_LIBRARIES</key><string>__TESTHOST__/Frameworks/libXCTestBundleInject.dylib:/usr/lib/libRPAC.dylib</string></dict>
            </dict><key>__xctestrun_metadata__</key><dict/></dict></plist>"#;
        let mut plan = Value::from_reader_xml(plan.as_bytes()).unwrap();
        patch(&mut plan, &[("E2E_PORT", "4711".into())]).unwrap();
        let test = plan.as_dictionary().unwrap()[TARGET].as_dictionary().unwrap();
        assert_eq!(test["PreferredScreenCaptureFormat"].as_string(), Some("screenshots"));
        assert_eq!(test["UserAttachmentLifetime"].as_string(), Some("keepNever"));
        assert!(!test.contains_key("UITargetAppPerformanceAntipatternCheckerEnabled") && test.contains_key("TestBundlePath"));
        let environment = test["EnvironmentVariables"].as_dictionary().unwrap();
        assert!(!environment.contains_key("DYLD_INSERT_LIBRARIES") && environment.contains_key("OS_ACTIVITY_DT_MODE"));
        assert_eq!(environment["E2E_PORT"].as_string(), Some("4711"));
        // What injects the tests themselves has to stay.
        let injected = test["TestingEnvironmentVariables"].as_dictionary().unwrap()["DYLD_INSERT_LIBRARIES"].as_string();
        assert_eq!(injected, Some("__TESTHOST__/Frameworks/libXCTestBundleInject.dylib"));
        assert!(patch(&mut Value::Dictionary(Dictionary::new()), &[]).is_err());
    }
}
