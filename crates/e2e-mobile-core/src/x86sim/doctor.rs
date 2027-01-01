//! `doctor` checks for `x86sim` on Linux x86-64.

use super::mcp::{find_binary, run_cli};
use super::{id_of, named};
use crate::call::Call;
use crate::types::{DoctorCheck, DoctorStatus, Outcome};
use serde::Deserialize;

#[derive(Deserialize)]
struct HostCheck {
    #[serde(default)]
    checks: Vec<CheckItem>,
    #[serde(default)]
    phones: Vec<CheckPhone>,
}

#[derive(Deserialize)]
struct CheckItem {
    name: String,
    level: String,
    detail: String,
    #[serde(default)]
    fix: Option<String>,
}

#[derive(Deserialize)]
struct CheckPhone {
    name: String,
    state: String,
    #[serde(default)]
    home: bool,
    #[serde(default)]
    os: String,
    #[serde(default)]
    model: String,
}

pub fn examine(device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let Some(program) = find_binary() else {
        return Ok(vec![DoctorCheck {
            name: "x86sim".into(),
            status: DoctorStatus::Fail,
            detail: "x86sim is not installed; iOS simulators on Linux require x86sim or a macOS host".into(),
            hint: Some("install x86sim (https://github.com/x86sim/x86sim) or run on macOS".into()),
            on_device: false,
        }]);
    };

    let target_name = match device_id {
        Some(id) => Some(named(id, call)?),
        None => None,
    };

    let output = run_cli(&program, ["check", "--json", "--no-aot"], call)?;
    let parsed: HostCheck = serde_json::from_str(&output.stdout).map_err(|error| {
        let stderr = output.stderr.trim();
        let detail = if stderr.is_empty() { format!("could not parse `x86sim check --json`: {error}") } else { stderr.to_owned() };
        crate::types::DriverFailure::engine(format!("{}: {detail}", call.label()))
    })?;

    let mut checks = Vec::new();
    for item in parsed.checks {
        let status = match item.level.as_str() {
            "ok" => DoctorStatus::Pass,
            "warn" => DoctorStatus::Warn,
            _ => DoctorStatus::Fail,
        };
        // Skip optional host extras that e2e does not depend on when they are only warnings.
        if status == DoctorStatus::Warn
            && matches!(
                item.name.as_str(),
                "Device sound"
                    | "Clipboard with this computer"
                    | "Asset catalogs with SVG images"
                    | "Asset catalogs with PDF images"
                    | "Asset catalogs with HEIC images"
                    | "Apple's simulator parts"
                    | "Answering permission prompts (x86sim dismiss)"
            )
        {
            continue;
        }
        checks.push(DoctorCheck { name: format!("x86sim {}", item.name.to_ascii_lowercase()), status, detail: item.detail, hint: item.fix, on_device: false });
    }

    if output.code != 0 && checks.iter().all(|c| c.status != DoctorStatus::Fail) {
        let stderr = output.stderr.trim();
        let detail = if stderr.is_empty() { format!("x86sim check exited with code {}", output.code) } else { stderr.to_owned() };
        checks.push(DoctorCheck { name: "x86sim check".into(), status: DoctorStatus::Fail, detail, hint: None, on_device: false });
    }

    if let Some(name) = target_name {
        match parsed.phones.iter().find(|phone| phone.name.eq_ignore_ascii_case(name)) {
            Some(phone) => {
                let detail = if phone.state == "running" && phone.home {
                    format!("{} ({}, {}) is booted", id_of(&phone.name), phone.model, phone.os)
                } else {
                    format!("{} ({}, {}) is {} and ready to boot", id_of(&phone.name), phone.model, phone.os, phone.state)
                };
                checks.push(DoctorCheck { name: "x86sim device".into(), status: DoctorStatus::Pass, detail, hint: None, on_device: true });
            }
            None => {
                let available = parsed.phones.iter().map(|p| id_of(&p.name)).collect::<Vec<_>>().join(", ");
                let hint = if available.is_empty() {
                    format!("create one with `x86sim device create --model \"iPhone 17 Pro\" {name}`")
                } else {
                    format!("available devices: {available}")
                };
                checks.push(DoctorCheck {
                    name: "x86sim device".into(),
                    status: DoctorStatus::Fail,
                    detail: format!("no x86sim device is named \"{name}\""),
                    hint: Some(hint),
                    on_device: true,
                });
            }
        }
    }

    Ok(checks)
}
