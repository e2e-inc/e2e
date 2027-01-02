use super::tool;
use crate::call::Call;
use crate::types::*;
use plist::Value;
use std::path::Path;
use std::process::Command;

pub fn not_installed(bundle_id: &str, call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{}: {bundle_id} is not installed", call.label()))
}

/// What an app's `Info.plist` says about it.
fn describe(info: &Value) -> Option<InstalledAppInfo> {
    let info = info.as_dictionary()?;
    let text = |key: &str| info.get(key).and_then(Value::as_string).filter(|text| !text.is_empty()).map(str::to_owned);
    Some(InstalledAppInfo { bundle_id: text("CFBundleIdentifier")?, name: text("CFBundleDisplayName").or_else(|| text("CFBundleName")) })
}

/// Reads what an `.app` or `.ipa` says it is.
pub fn inspect(path: &str, call: &Call) -> Outcome<InstalledAppInfo> {
    let refused = |why: &str| DriverFailure::invalid_argument(format!("{}: {path} {why}", call.label()));
    let file = Path::new(path);
    if !file.is_absolute() || !file.exists() {
        return Err(refused("does not exist, or is not an absolute path"));
    }
    let info = if file.is_dir() {
        Value::from_file(file.join("Info.plist")).ok()
    } else {
        // Its `*` matches a `/` too, and so the apps for a watch and the App Clips inside.
        let output = tool::run(Command::new("/usr/bin/unzip").args(["-p", path, "Payload/*.app/Info.plist", "-x", "Payload/*/*/*"]), call)?;
        Value::from_reader(std::io::Cursor::new(output.stdout)).ok()
    };
    info.as_ref().and_then(describe).ok_or_else(|| refused("is not an iOS app: it has no Info.plist that names one"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_archive_is_the_app_it_installs_and_none_inside_it() {
        let root = std::env::temp_dir().join(format!("e2e-ipa-{}", std::process::id()));
        for (app, id) in [
            ("Payload/Shop [1].app/Watch/W.app", "dev.shop.watch"),
            ("Payload/Shop [1].app/AppClips/C.app", "dev.shop.clip"),
            ("Payload/Shop [1].app", "dev.shop"),
        ] {
            std::fs::create_dir_all(root.join(app)).unwrap();
            Value::Dictionary([("CFBundleIdentifier".to_owned(), Value::from(id))].into_iter().collect())
                .to_file_xml(root.join(app).join("Info.plist"))
                .unwrap();
        }
        let zipped = Command::new("/usr/bin/zip").args(["-qr", "shop.ipa", "Payload"]).current_dir(&root).status().unwrap();
        let call = Call::new("installApp", std::time::Duration::from_secs(60), crate::call::CancelToken::default());
        let read = inspect(&root.join("shop.ipa").to_string_lossy(), &call);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(zipped.success());
        assert_eq!(read.unwrap().bundle_id, "dev.shop");
    }
}
