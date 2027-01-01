//! x86Sim backend: drives Apple's iOS simulators on Linux x86-64 through a persistent `x86sim mcp` process.

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod doctor;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod mcp;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod session;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod tree;

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::*;

const PREFIX: &str = "x86sim:";

/// The x86Sim device name inside an `x86sim:<name>` id.
pub fn device_of(device_id: &str) -> Option<&str> {
    device_id.strip_prefix(PREFIX)
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn id_of(name: &str) -> String {
    format!("{PREFIX}{name}")
}

pub fn is_x86sim(device_id: &str) -> bool {
    device_of(device_id).is_some()
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub fn is_available() -> bool {
    mcp::find_binary().is_some()
}

#[derive(Default)]
pub struct X86sim {}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub(crate) fn named<'a>(device_id: &'a str, call: &Call) -> Outcome<&'a str> {
    let name = device_of(device_id).unwrap_or_default();
    if is_device_name(name) {
        return Ok(name);
    }
    Err(DriverFailure::invalid_config(format!("{}: \"{device_id}\" names no x86sim device", call.label()))
        .with_hint("write x86sim:<name>, using letters, digits, `-`, `_`, or `.`"))
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn is_device_name(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[derive(serde::Deserialize)]
struct PhoneListResponse {
    #[serde(default)]
    phones: Vec<PhoneSummary>,
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[derive(serde::Deserialize)]
struct PhoneSummary {
    name: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    home: bool,
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
impl PhoneSummary {
    /// Exclude watchOS, visionOS, and macOS retail guests so auto-selection only picks iOS/iPadOS/tvOS targets.
    fn is_mobile_or_tv(&self) -> bool {
        let os = self.os.to_ascii_lowercase();
        let model = self.model.to_ascii_lowercase();
        !(os.starts_with("watchos")
            || os.starts_with("visionos")
            || os.starts_with("macos")
            || os.starts_with("homeview")
            || model.contains("watch")
            || model.contains("vision")
            || model.contains("macbook"))
    }

    fn into_device_info(self) -> DeviceInfo {
        let kind = if self.model.contains("Apple TV") || self.os.starts_with("tvOS") { DeviceKind::Tv } else { DeviceKind::Simulator };
        let os_version = self.os.split_once(' ').map(|(_, ver)| ver.to_owned()).filter(|v| !v.is_empty()).or_else(|| (!self.os.is_empty()).then_some(self.os));
        DeviceInfo {
            id: id_of(&self.name),
            name: self.name,
            platform: Platform::Ios,
            kind,
            backend: DeviceBackend::X86sim,
            os_version,
            booted: self.state == "running" && self.home,
        }
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn list_phones(program: &std::path::Path, call: &Call) -> Outcome<Vec<PhoneSummary>> {
    let output = mcp::run_cli(program, ["device", "list", "--json"], call)?;
    if output.code != 0 {
        let reason = output.stderr.trim();
        let detail = if reason.is_empty() { format!("x86sim device list exited with {}", output.code) } else { reason.to_owned() };
        return Err(DriverFailure::engine(format!("{}: {detail}", call.label())));
    }
    let parsed: PhoneListResponse = serde_json::from_str(&output.stdout)
        .map_err(|error| DriverFailure::engine(format!("{}: could not parse x86sim device list: {error}", call.label())))?;
    Ok(parsed.phones)
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
impl MobileBackend for X86sim {
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        let Some(program) = mcp::find_binary() else {
            return Err(DriverFailure::unsupported("x86sim is not installed; iOS simulators on Linux require x86sim or a macOS host"));
        };
        let phones = list_phones(&program, call)?;
        Ok(phones.into_iter().filter(PhoneSummary::is_mobile_or_tv).map(PhoneSummary::into_device_info).collect::<Vec<_>>().into())
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        let name = named(device_id, call)?;
        let program = mcp::require_binary(call)?;
        let phones = list_phones(&program, call)?;
        let Some(phone) = phones.into_iter().find(|p| p.name.eq_ignore_ascii_case(name)) else {
            return Err(DriverFailure::invalid_config(format!("{}: no x86sim device is named \"{name}\"", call.label()))
                .with_hint(format!("create one with `x86sim device create --model \"iPhone 17 Pro\" {name}`")));
        };
        let actual_name = phone.name.clone();
        if phone.state == "running" && phone.home {
            return Ok(phone.into_device_info());
        }

        if phone.state != "running" && phone.state != "starting" {
            let start = mcp::run_cli(&program, ["start", &actual_name], call)?;
            if start.code != 0 {
                let reason = start.stderr.trim();
                let detail = if reason.is_empty() { format!("x86sim start exited with {}", start.code) } else { reason.to_owned() };
                return Err(DriverFailure::engine(format!("{}: {detail}", call.label())));
            }
        }

        let wait_secs = call.remaining().as_secs().max(1).to_string();
        let wait = mcp::run_cli(&program, ["--phone", &actual_name, "wait", "home", &wait_secs], call)?;
        if wait.code != 0 {
            let reason = wait.stderr.trim();
            let detail = if reason.is_empty() { format!("x86sim wait home exited with {}", wait.code) } else { reason.to_owned() };
            return Err(DriverFailure::engine(format!("{}: {detail}", call.label())));
        }

        let refreshed = list_phones(&program, call)?
            .into_iter()
            .find(|p| p.name.eq_ignore_ascii_case(&actual_name))
            .ok_or_else(|| DriverFailure::engine(format!("{}: device \"{actual_name}\" disappeared after boot", call.label())))?;
        Ok(refreshed.into_device_info())
    }

    fn open(&self, config: &DeviceSessionConfig, _: &Claim, call: &Call) -> Outcome<OpenedSession> {
        let name = named(&config.device_id, call)?;
        let program = mcp::require_binary(call)?;
        let phones = list_phones(&program, call)?;
        let Some(phone) = phones.into_iter().find(|p| p.name.eq_ignore_ascii_case(name)) else {
            return Err(DriverFailure::invalid_config(format!("{}: no x86sim device is named \"{name}\"", call.label()))
                .with_hint(format!("create one with `x86sim device create --model \"iPhone 17 Pro\" {name}`")));
        };
        let actual_name = phone.name.clone();
        let info = phone.into_device_info();
        if !info.booted {
            return Err(DriverFailure::invalid_config(format!("{}: {} is not booted", call.label(), info.id))
                .with_hint(format!("boot it with `x86sim start {actual_name}`")));
        }
        let mcp = mcp::McpClient::start(&program, call)?;
        let session = session::X86simSession::open(actual_name, info, mcp, call)?;
        let device = session.device().clone();
        let scale = session.scale();
        Ok(OpenedSession { device, unit: CoordinateUnit::Pt, scale, session: Box::new(session) })
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        doctor::examine(device_id, call)
    }
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
impl MobileBackend for X86sim {
    fn list_devices(&self, _: &Call) -> Outcome<DeviceList> {
        Ok(Vec::new().into())
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        Err(not_here(device_id, call))
    }

    fn open(&self, config: &DeviceSessionConfig, _: &Claim, call: &Call) -> Outcome<OpenedSession> {
        Err(not_here(&config.device_id, call))
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        device_id.map_or_else(|| Ok(Vec::new()), |id| Err(not_here(id, call)))
    }
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
fn not_here(device_id: &str, call: &Call) -> DriverFailure {
    let base = DriverFailure::unsupported(format!("{}: {device_id} needs x86sim, which runs on Linux x86-64 only", call.label()));
    #[cfg(target_os = "macos")]
    {
        base.with_hint("name a macOS simulator UDID or connected iPhone")
    }
    #[cfg(not(target_os = "macos"))]
    {
        base
    }
}

#[cfg(all(test, target_os = "linux", target_arch = "x86_64"))]
mod tests;
