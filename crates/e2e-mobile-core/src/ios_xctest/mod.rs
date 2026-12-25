//! iPhones and iPads, and simulators on request, driven through a persistent XCTest runner.
//!
//! The runner, `ios-runner/`, is a small server inside an XCTest bundle. It carries out one request at a time and decides
//! nothing. This module builds, signs, starts, and finds it: a simulator's is on loopback, and a phone's is behind
//! `usbmuxd` or in CoreDevice's tunnel.

#[cfg(target_os = "macos")]
mod build;
#[cfg(target_os = "macos")]
mod client;
#[cfg(target_os = "macos")]
mod devicectl;
#[cfg(target_os = "macos")]
mod doctor;
#[cfg(target_os = "macos")]
mod launch;
#[cfg(target_os = "macos")]
mod protocol;
#[cfg(target_os = "macos")]
mod session;
#[cfg(target_os = "macos")]
mod signing;
#[cfg(target_os = "macos")]
mod simctl;
#[cfg(target_os = "macos")]
mod tool;
#[cfg(target_os = "macos")]
mod tree;
#[cfg(target_os = "macos")]
mod usbmuxd;

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::*;
#[cfg(target_os = "macos")]
use std::sync::Arc;
#[cfg(target_os = "macos")]
pub(crate) use tool::developer_dir;

#[derive(Default)]
pub struct IosXctest {
    #[cfg(target_os = "macos")]
    launcher: launch::Launcher,
}

#[cfg(not(target_os = "macos"))]
fn needs_mac<T>() -> Outcome<T> {
    Err(DriverFailure::unsupported("iPhones are driven from a Mac only, since Xcode runs nowhere else"))
}

#[cfg(target_os = "macos")]
impl MobileBackend for IosXctest {
    /// Phones alone: `ios_sim` lists the simulators, which this backend drives when a session names it.
    fn list_devices(&self, call: &Call) -> Outcome<DeviceList> {
        Ok(devicectl::list(call)?.iter().map(devicectl::Phone::info).collect::<Vec<_>>().into())
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        if crate::ios_sim::is_simulator(device_id) {
            return simctl::boot(device_id, call);
        }
        let phone = devicectl::find(device_id, call)?;
        phone.obstacle().map_or(Ok(phone.info()), Err)
    }

    fn open(&self, config: &DeviceSessionConfig, _claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        let place = launch::Place::new(&config.device_id, &signing::ThisMac(call))?;
        let launch::Running { link, device, greeting } = self.launcher.open(&place, call)?;
        let host: Arc<dyn session::Host> =
            if place.is_phone() { Arc::new(devicectl::Devicectl { udid: place.udid.clone() }) } else { Arc::new(simctl::Simctl { udid: place.udid.clone() }) };
        let launcher = self.launcher.clone();
        let start = Box::new(move |call: &Call| Ok(launcher.open(&place, call)?.link));
        let session = session::Session::new(link, greeting.scale, host, start);
        Ok(OpenedSession { device, unit: CoordinateUnit::Pt, scale: greeting.scale, session: Box::new(session) })
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        doctor::check(device_id, call)
    }
}

#[cfg(not(target_os = "macos"))]
impl MobileBackend for IosXctest {
    fn list_devices(&self, _call: &Call) -> Outcome<DeviceList> {
        needs_mac()
    }

    fn boot(&self, _device_id: &str, _call: &Call) -> Outcome<DeviceInfo> {
        needs_mac()
    }

    fn open(&self, _config: &DeviceSessionConfig, _claim: &Claim, _call: &Call) -> Outcome<OpenedSession> {
        needs_mac()
    }

    fn doctor(&self, _device_id: Option<&str>, _call: &Call) -> Outcome<Vec<DoctorCheck>> {
        needs_mac()
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
