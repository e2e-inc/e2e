//! What this Mac installed last on an iOS device or simulator. Installing a build takes half a second to several seconds even
//! when the device has it already, so the same one is not sent again.

use super::build::{private_dir, private_file};
use crate::call::Call;
use crate::types::{AppInstallParams, Outcome};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::thread::{ScopedJoinHandle, scope};

/// The apps remembered for one phone. The one installed longest ago makes room for a new one.
const MOST: usize = 32;

/// A build that was installed, and the folder iOS put it in: every install, even of the same build, gets a new one. So the
/// phone still has this build as long as its app is in that folder.
#[derive(Serialize, Deserialize)]
struct Installed {
    bundle_id: String,
    digest: String,
    url: String,
}

/// An app on the phone: its folder, and the processes that run from it.
pub struct Found {
    pub url: String,
    pub pids: Vec<u64>,
}

#[derive(PartialEq)]
struct Entry {
    path: PathBuf,
    mode: u32,
    length: u64,
    inode: u64,
    /// No program can set it, as it can the time of the last write.
    changed: (i64, i64),
}

/// The files of an `.app`, or an `.ipa` alone. Two that are equal have the same content, if it is one path at two times.
#[derive(PartialEq)]
struct Build {
    root: PathBuf,
    entries: Vec<Entry>,
}

impl Build {
    /// `None` for a build that cannot be told from another: one that cannot be read, or that links to what may be outside.
    fn read(path: &str) -> Option<Self> {
        let root = std::fs::canonicalize(path).ok()?;
        let (mut entries, mut left) = (Vec::new(), vec![root.clone()]);
        while let Some(path) = left.pop() {
            let found = std::fs::symlink_metadata(&path).ok()?;
            if found.is_dir() {
                for entry in std::fs::read_dir(&path).ok()? {
                    left.push(entry.ok()?.path());
                }
            } else if !found.is_file() {
                return None;
            }
            let changed = (found.ctime(), found.ctime_nsec());
            entries.push(Entry { path, mode: found.mode(), length: found.len(), inode: found.ino(), changed });
        }
        entries.sort_by(|one, other| one.path.cmp(&other.path));
        Some(Self { root, entries })
    }

    /// Names the build by its files alone: where it is and when it was written do not count.
    fn digest(&self, call: &Call) -> Option<String> {
        let mut hash = Sha256::new();
        let mut chunk = vec![0; 1 << 20];
        for Entry { path, mode, .. } in &self.entries {
            let name = path.strip_prefix(&self.root).ok()?.as_os_str().as_bytes();
            hash.update((name.len() as u64).to_be_bytes());
            hash.update(name);
            hash.update(mode.to_be_bytes());
            if path.is_dir() {
                continue;
            }
            let mut file = File::open(path).ok()?;
            let mut content = Sha256::new();
            loop {
                call.check().ok()?;
                match file.read(&mut chunk).ok()? {
                    0 => break,
                    length => content.update(&chunk[..length]),
                }
            }
            hash.update(content.finalize());
        }
        Some(hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
    }
}

fn join<T>(thread: ScopedJoinHandle<'_, T>) -> T {
    thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

/// The builds on one phone. Losing the file costs an install, and nothing else.
pub struct Installs {
    pub file: PathBuf,
}

impl Installs {
    fn read(&self) -> Vec<Installed> {
        std::fs::read(&self.file).ok().and_then(|content| serde_json::from_slice(&content).ok()).unwrap_or_default()
    }

    fn write(&self, apps: &[Installed]) {
        if let Some(parent) = self.file.parent() {
            let _ = private_dir(parent);
        }
        if let Ok(content) = serde_json::to_vec(apps) {
            let _ = private_file(&self.file, &content);
        }
    }

    pub fn forget(&self, bundle_id: &str) {
        let mut apps = self.read();
        let known = apps.len();
        apps.retain(|app| app.bundle_id != bundle_id);
        if apps.len() < known {
            self.write(&apps);
        }
    }

    fn remember(&self, app: Installed) {
        let mut apps = self.read();
        apps.retain(|known| known.bundle_id != app.bundle_id);
        apps.push(app);
        self.write(&apps[apps.len().saturating_sub(MOST)..]);
    }

    /// Installs a build with `send`, which answers the folder it went to. When `find` still has the app in the folder that this
    /// very build went to, it only ends the app, as an install does, and answers `true`.
    pub fn install(
        &self,
        params: &AppInstallParams,
        bundle_id: &str,
        find: impl FnOnce() -> Outcome<Option<Found>>,
        end: impl FnOnce(&[u64]) -> Outcome<()>,
        send: impl FnOnce() -> Outcome<Option<String>>,
        call: &Call,
    ) -> Outcome<bool> {
        let build = Build::read(&params.path);
        let digest = || build.as_ref()?.digest(call);
        // A build that was written to meanwhile may not be the one that was read.
        let unchanged = || Build::read(&params.path) == build;
        let mut named = None;
        if let Some(known) = self.read().into_iter().find(|app| app.bundle_id == bundle_id && !params.reinstall) {
            let found = scope(|scope| {
                let name = scope.spawn(digest);
                let found = find();
                named = join(name);
                found
            });
            if let Ok(Some(found)) = found
                && found.url == known.url
                && named.as_ref() == Some(&known.digest)
                && unchanged()
            {
                match end(&found.pids) {
                    Ok(()) => return Ok(true),
                    Err(failure) if call.check().is_err() => return Err(failure),
                    Err(_) => {}
                }
            }
        }
        self.forget(bundle_id);
        let (sent, named) = scope(|scope| {
            let name = scope.spawn(|| named.or_else(digest));
            (send(), join(name))
        });
        if let (Some(url), Some(digest)) = (sent?, named)
            && unchanged()
        {
            self.remember(Installed { bundle_id: bundle_id.to_owned(), digest, url });
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;
    use crate::types::DriverFailure;
    use std::cell::{Cell, RefCell};
    use std::time::Duration;

    const SHOP: &str = "dev.shop";

    /// A phone that puts every install in a new folder, as iOS does, and an app on the Mac to install on it.
    struct Desk {
        root: PathBuf,
        folder: RefCell<Option<String>>,
        sent: Cell<usize>,
        ended: RefCell<Vec<u64>>,
    }

    impl Desk {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("e2e-installs-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join("Shop.app/Frameworks")).unwrap();
            let desk = Self { root, folder: RefCell::default(), sent: Cell::default(), ended: RefCell::default() };
            desk.write("Shop.app/Shop", "code");
            desk.write("Shop.app/Frameworks/Cart", "cart");
            desk
        }

        fn write(&self, file: &str, content: &str) {
            std::fs::write(self.root.join(file), content).unwrap();
        }

        /// A new one each time, as each process has its own.
        fn installs(&self) -> Installs {
            Installs { file: self.root.join("installs.json") }
        }

        fn send(&self) -> Outcome<Option<String>> {
            self.sent.set(self.sent.get() + 1);
            let folder = Some(format!("file:///{}/Shop.app/", self.sent.get()));
            self.folder.replace(folder.clone());
            Ok(folder)
        }

        fn install_with(&self, build: &str, reinstall: bool, meanwhile: impl FnOnce(), send: impl FnOnce() -> Outcome<Option<String>>) -> Outcome<bool> {
            let params = AppInstallParams { path: self.root.join(build).to_string_lossy().into_owned(), bundle_id: None, reinstall };
            let find = || {
                meanwhile();
                Ok(self.folder.borrow().clone().map(|url| Found { url, pids: vec![41] }))
            };
            let end = |pids: &[u64]| {
                self.ended.borrow_mut().extend(pids);
                Ok(())
            };
            self.installs().install(&params, SHOP, find, end, send, &Call::new("installApp", Duration::from_secs(60), CancelToken::default()))
        }

        /// Whether installing the build sends it to the phone.
        fn sends(&self, build: &str, reinstall: bool) -> bool {
            let before = self.sent.get();
            let skipped = self.install_with(build, reinstall, || (), || self.send()).unwrap();
            assert_eq!(skipped, self.sent.get() == before);
            !skipped
        }
    }

    impl Drop for Desk {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn a_build_the_phone_has_is_not_sent_again_and_its_app_is_ended() {
        let desk = Desk::new("same");
        desk.write("Shop.ipa", "archive");
        for build in ["Shop.app", "Shop.ipa"] {
            assert!(desk.sends(build, false), "{build} is new");
            assert!(desk.ended.take().is_empty());
            assert!(!desk.sends(build, false), "{build} is there");
            assert_eq!(desk.ended.take(), [41]);
        }
        assert!(desk.sends("Shop.app", false), "the archive took its place");
        assert!(desk.sends("Shop.app", true), "a reinstall always sends it");
        assert!(!desk.sends("Shop.app", false));
    }

    #[test]
    fn a_build_with_any_change_is_sent() {
        let desk = Desk::new("changed");
        let cart = desk.root.join("Shop.app/Frameworks/Cart");
        let written = std::fs::metadata(&cart).unwrap().modified().unwrap();
        desk.sends("Shop.app", false);
        desk.write("Shop.app/Frameworks/Cart", "card");
        // Neither its length nor its time tells.
        File::options().write(true).open(&cart).unwrap().set_modified(written).unwrap();
        assert!(desk.sends("Shop.app", false), "one byte is another");
        std::fs::rename(&cart, desk.root.join("Shop.app/Frameworks/Card")).unwrap();
        assert!(desk.sends("Shop.app", false), "a file has another name");
        assert!(!desk.sends("Shop.app", false));
        std::os::unix::fs::symlink(desk.root.join("elsewhere"), desk.root.join("Shop.app/Link")).unwrap();
        assert!(desk.sends("Shop.app", false) && desk.sends("Shop.app", false), "what a link leads to may change unseen");
    }

    #[test]
    fn a_phone_whose_app_was_replaced_or_removed_gets_the_build() {
        let desk = Desk::new("replaced");
        desk.sends("Shop.app", false);
        *desk.folder.borrow_mut() = Some("file:///another/Shop.app/".into());
        assert!(desk.sends("Shop.app", false));
        *desk.folder.borrow_mut() = None;
        assert!(desk.sends("Shop.app", false));
        desk.installs().forget(SHOP);
        assert!(desk.sends("Shop.app", false));
        assert!(!desk.sends("Shop.app", false));
    }

    #[test]
    fn an_install_that_failed_or_whose_build_changed_meanwhile_is_not_remembered() {
        let desk = Desk::new("meanwhile");
        desk.sends("Shop.app", false);
        desk.install_with("Shop.app", true, || (), || Err(DriverFailure::engine("no space"))).unwrap_err();
        assert!(desk.sends("Shop.app", false));
        let rebuilt = || {
            desk.write("Shop.app/Shop", "edit");
            let folder = desk.send();
            desk.write("Shop.app/Shop", "code");
            folder
        };
        // The phone has another app by then, so the build is known before it is sent.
        *desk.folder.borrow_mut() = Some("file:///another/Shop.app/".into());
        desk.install_with("Shop.app", false, || (), rebuilt).unwrap();
        assert!(desk.sends("Shop.app", false));
    }

    #[test]
    fn a_build_that_is_written_to_while_the_phone_is_asked_is_sent() {
        let desk = Desk::new("asked");
        desk.sends("Shop.app", false);
        // Its content stays, so that the digest matches whenever it is read.
        let written = || File::options().write(true).open(desk.root.join("Shop.app/Shop")).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
        assert!(!desk.install_with("Shop.app", false, written, || desk.send()).unwrap());
    }

    #[test]
    fn a_build_is_remembered_when_its_record_directory_does_not_exist_yet() {
        let desk = Desk::new("nested");
        let installs = Installs { file: desk.root.join("nested/ios-sim/installs.json") };
        let params = AppInstallParams { path: desk.root.join("Shop.app").to_string_lossy().into_owned(), bundle_id: None, reinstall: false };
        let call = Call::new("installApp", Duration::from_secs(10), CancelToken::default());
        let find = || Ok(desk.folder.borrow().clone().map(|url| Found { url, pids: Vec::new() }));
        assert!(!installs.install(&params, SHOP, find, |_| Ok(()), || desk.send(), &call).unwrap());
        assert!(installs.install(&params, SHOP, find, |_| Ok(()), || desk.send(), &call).unwrap());
        assert_eq!(desk.sent.get(), 1);
    }
}
