//! Best-effort wait for Android default network state after airplane mode or Wi-Fi toggles.

use std::time::{Duration, Instant};

use super::adb::Device;
use crate::call::Call;
use crate::types::{DriverErrorCode, Outcome};

/// How long to wait for Android to report a validated default network after turning radios back on.
const NETWORK_UP: Duration = Duration::from_secs(10);
/// How long to wait for Android to tear down its default network after turning airplane mode on.
const NETWORK_DOWN: Duration = Duration::from_secs(5);
/// Grace window for a newly active default network to gain `VALIDATED` before accepting an unvalidated LAN/captive link.
const VALIDATION_GRACE: Duration = Duration::from_secs(2);
const NETWORK_POLL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq, Eq)]
enum DefaultNetwork {
    Down,
    Unvalidated(String),
    Validated,
}

/// Parses `dumpsys connectivity` for the default network state.
/// Returns `None` when the `Active default network:` header is absent (older or customized Android image).
fn default_network_state(dump: &str) -> Option<DefaultNetwork> {
    let mut lines = dump.lines();
    let id = lines.by_ref().find_map(|line| line.trim().strip_prefix("Active default network:"))?.trim();
    if id.is_empty() || id.eq_ignore_ascii_case("none") || id.eq_ignore_ascii_case("null") {
        return Some(DefaultNetwork::Down);
    }
    let needle = format!("network{{{id}}}");
    let agent = lines.find(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with("NetworkAgentInfo{") && trimmed.contains(&needle) && trimmed.contains("nc{")
    });
    let Some(agent) = agent else {
        return Some(DefaultNetwork::Validated);
    };
    let validated =
        agent.split_once("nc{").is_some_and(|(_, caps)| caps.split(|ch: char| !(ch.is_ascii_uppercase() || ch == '_')).any(|token| token == "VALIDATED"));
    Some(if validated { DefaultNetwork::Validated } else { DefaultNetwork::Unvalidated(id.to_owned()) })
}

/// Polls `dumpsys connectivity` until Android's default network matches `connected` (`true` = validated
/// default network, or unvalidated after `VALIDATION_GRACE`; `false` = default network is `none`).
/// Best-effort: returns `Ok(())` on cap expiry or unreadable output, while propagating caller cancellation.
pub(super) fn wait_for_network(device: &Device, connected: bool, call: &Call) -> Outcome<()> {
    let cap = if connected { NETWORK_UP } else { NETWORK_DOWN };
    wait_for_network_with(device, connected, call, cap, VALIDATION_GRACE, NETWORK_POLL)
}

fn wait_for_network_with(device: &Device, connected: bool, call: &Call, cap: Duration, grace: Duration, poll: Duration) -> Outcome<()> {
    if call.token().is_cancelled() {
        return Err(call.check().unwrap_err().delivered());
    }
    let limit = cap.min(call.remaining() / 2);
    if limit.is_zero() {
        return Ok(());
    }
    let capped = call.capped(limit);
    let mut unvalidated: Option<(String, Instant)> = None;
    let ready = capped.until(limit, poll, || match device.shell("dumpsys connectivity", &capped) {
        Ok(answer) => match default_network_state(&answer.text()) {
            None => Ok(Some(())),
            Some(DefaultNetwork::Down) => {
                unvalidated = None;
                Ok((!connected).then_some(()))
            }
            Some(DefaultNetwork::Validated) => Ok(connected.then_some(())),
            Some(DefaultNetwork::Unvalidated(id)) => {
                if !connected {
                    return Ok(None);
                }
                let since = match &unvalidated {
                    Some((prev_id, since)) if prev_id == &id => *since,
                    _ => {
                        let now = Instant::now();
                        unvalidated = Some((id, now));
                        now
                    }
                };
                Ok((since.elapsed() >= grace).then_some(()))
            }
        },
        Err(failure) if failure.code == DriverErrorCode::Cancelled => Err(failure),
        Err(_) => Ok(if call.token().is_cancelled() { None } else { Some(()) }),
    });
    if call.token().is_cancelled() {
        return Err(call.check().unwrap_err().delivered());
    }
    match ready {
        Ok(_) => Ok(()),
        Err(failure) if failure.code == DriverErrorCode::Timeout => Ok(()),
        Err(failure) => Err(failure.delivered()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::android::adb::tests::{FakeAdb, packet};
    use crate::call::CancelToken;
    use std::io::Write;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const VALIDATED_101: &str = "Active default network: 101\n  NetworkAgentInfo{network{101} nc{[ Transports: WIFI Capabilities: INTERNET&VALIDATED ]}}\n";
    const UNVALIDATED_101: &str = "Active default network: 101\n  NetworkAgentInfo{network{101} Score(Policies : EVER_VALIDATED&ACCEPT_UNVALIDATED) nc{[ Transports: WIFI Capabilities: INTERNET ]}}\n";
    const UNVALIDATED_102: &str = "Active default network: 102\n  NetworkAgentInfo{network{102} nc{[ Transports: WIFI Capabilities: INTERNET ]}}\n";
    const DOWN: &str = "Active default network: none\n";

    fn fake_connectivity(reply: impl Fn(usize) -> &'static str + Send + Sync + 'static) -> (FakeAdb, Device, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let adb = FakeAdb::new(move |asked, stream| {
            if asked.ends_with(":features") {
                let _ = stream.write_all(b"0008abb_exec");
                return;
            }
            if asked.contains("dumpsys connectivity") {
                let text = reply(count.fetch_add(1, Ordering::SeqCst));
                let _ = stream.write_all(&[packet(1, text.as_bytes()), packet(3, &[0])].concat());
            }
        });
        let init = Call::new("init", Duration::from_secs(5), CancelToken::default());
        let device = adb.server.device("emulator-5554", &init).unwrap();
        (adb, device, calls)
    }

    #[test]
    fn parses_active_default_network_and_exact_validated_token() {
        assert_eq!(default_network_state(VALIDATED_101), Some(DefaultNetwork::Validated));
        assert_eq!(default_network_state(UNVALIDATED_101), Some(DefaultNetwork::Unvalidated("101".into())));
        assert_eq!(
            default_network_state("Log: network{101} seen earlier\nActive default network: 101\n  NetworkAgentInfo{network{101} nc{[ INTERNET&VALIDATED ]}}\n"),
            Some(DefaultNetwork::Validated)
        );
        assert_eq!(default_network_state("Active default network: 101\n"), Some(DefaultNetwork::Validated));
        assert_eq!(default_network_state(DOWN), Some(DefaultNetwork::Down));
        assert_eq!(default_network_state("Active default network: null\n"), Some(DefaultNetwork::Down));
        assert_eq!(default_network_state("unrecognized output\n"), None);
    }

    #[test]
    fn waits_for_validated_network_up_and_accepts_captive_after_grace() {
        let (_adb, device, calls) = fake_connectivity(|n| match n {
            0 => DOWN,
            1 => UNVALIDATED_101,
            _ => VALIDATED_101,
        });
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, true, &call, Duration::from_secs(2), Duration::from_secs(1), Duration::from_millis(5)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // Unvalidated LAN/captive link finishes cleanly once grace expires instead of waiting the full 10s cap.
        let (_adb, device, calls) = fake_connectivity(|_| UNVALIDATED_101);
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, true, &call, Duration::from_secs(5), Duration::from_millis(15), Duration::from_millis(5)).unwrap();
        assert!(calls.load(Ordering::SeqCst) >= 2);

        // Switching from unvalidated network 101 to unvalidated 102 restarts the grace window.
        let switched_at = Arc::new(std::sync::Mutex::new(None::<Instant>));
        let mark = switched_at.clone();
        let (_adb, device, _calls) = fake_connectivity(move |n| {
            if n == 0 {
                UNVALIDATED_101
            } else {
                mark.lock().unwrap().get_or_insert_with(Instant::now);
                UNVALIDATED_102
            }
        });
        let grace = Duration::from_millis(40);
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, true, &call, Duration::from_secs(5), grace, Duration::from_millis(5)).unwrap();
        let since_switch = switched_at.lock().unwrap().expect("network 102 should have been observed");
        assert!(since_switch.elapsed() >= grace, "network 102 must receive a full grace window");
    }

    #[test]
    fn teardown_waits_for_down_even_when_unvalidated_network_is_still_active() {
        let (_adb, device, calls) = fake_connectivity(|n| match n {
            0 => VALIDATED_101,
            1 => UNVALIDATED_101,
            _ => DOWN,
        });
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, false, &call, Duration::from_secs(2), Duration::from_secs(1), Duration::from_millis(5)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn handles_missing_header_cap_expiry_zero_budget_and_cancellation() {
        let (_adb, device, calls) = fake_connectivity(|_| "Service connectivity not found\n");
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, true, &call, Duration::from_secs(2), Duration::from_secs(1), Duration::from_millis(5)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Zero remaining budget returns Ok (best-effort), not Timeout.
        let (_adb, device, calls) = fake_connectivity(|_| DOWN);
        wait_for_network(&device, true, &Call::new("test", Duration::ZERO, CancelToken::default())).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Always down resolves Ok when cap expires.
        let (_adb, device, calls) = fake_connectivity(|_| DOWN);
        let call = Call::new("test", Duration::from_secs(5), CancelToken::default());
        wait_for_network_with(&device, true, &call, Duration::from_millis(120), Duration::from_secs(1), Duration::from_millis(5)).unwrap();
        assert!(calls.load(Ordering::SeqCst) >= 2);

        // Caller cancellation propagates Cancelled (delivered: true).
        let token = CancelToken::default();
        let cancel = token.clone();
        let (_adb, device, _calls) = fake_connectivity(move |_| {
            cancel.cancel();
            DOWN
        });
        let err = wait_for_network_with(
            &device,
            true,
            &Call::new("test", Duration::from_secs(5), token),
            Duration::from_secs(2),
            Duration::from_secs(1),
            Duration::from_millis(5),
        )
        .unwrap_err();
        assert_eq!((err.code, err.delivered), (DriverErrorCode::Cancelled, true));
    }
}
