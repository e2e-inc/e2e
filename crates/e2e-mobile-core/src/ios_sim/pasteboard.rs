//! The simulator's clipboard, through a pasteboard of its own on this Mac, so the user's clipboard is never touched.

use super::device::Device;
use super::objc::*;
use super::worker::change;
use crate::call::Call;
use crate::types::*;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyObject, Bool};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_foundation::{NSObject, NSString};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const APP_KIT: &str = "/System/Library/Frameworks/AppKit.framework/AppKit";
const PLUS: &str = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Frameworks/SimPasteboardPlus.framework/SimPasteboardPlus";
const TEXT: &str = "public.utf8-plain-text";

/// How long the simulator gets to answer, first and when it is asked again.
const ANSWERS: [Duration; 2] = [Duration::from_millis(250), Duration::from_millis(750)];

/// How long the text may take to follow the change if the delegate callback did not fire.
const FILLS: Duration = Duration::from_millis(100);

/// How many links a text is pushed over.
const LINKS: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pull {
    None,
    /// `SimPasteboardDelegate` signalled all snapshot flavors were written to `local`.
    Applied,
    /// Fallback when only `changeCount` advanced without the delegate callback.
    Changed,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = Arc<AtomicU64>]
    struct Applied;

    impl Applied {
        #[unsafe(method(simPasteboardDidApplySnapshot:fromHost:incomingGeneration:toPasteboard:atGeneration:))]
        fn did_apply(&self, _iface: *mut AnyObject, _host: *mut AnyObject, _incoming: isize, _pasteboard: *mut AnyObject, _at: isize) {
            self.ivars().fetch_add(1, Ordering::Release);
        }
    }
);

impl Applied {
    fn new(counter: Arc<AtomicU64>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(counter);
        unsafe { msg_send![super(this), init] }
    }
}

pub struct Pasteboard {
    device: Device,
    link: Link,
}

impl Pasteboard {
    pub fn connect(device: &Device) -> Outcome<Self> {
        Ok(Self { device: device.clone(), link: Link::connect(device)? })
    }

    /// Writes the text, and returns once the simulator has it.
    pub fn write(&mut self, text: &str, touched: &AtomicBool, call: &Call) -> Outcome<()> {
        let device = &self.device;
        push_until_taken(&mut self.link, || Link::connect(device), touched, call, |link| link.put(text), |link| link.holds(text, call))
    }

    /// `None` when the clipboard holds no text.
    pub fn read(&mut self, call: &Call) -> Outcome<Option<String>> {
        let mut pulled = self.link.pull(ANSWERS[1], call)?;
        if pulled == Pull::None {
            // An empty clipboard may bring no change, and neither does a link that broke. What was put there last is no answer,
            // and a new link starts with nothing.
            self.link = Link::connect(&self.device)?;
            pulled = self.link.pull(ANSWERS[1], call)?;
        }
        self.link.read_after(pulled, call)
    }
}

struct Local(Id);

impl Drop for Local {
    fn drop(&mut self) {
        let _ = guard("letting go of the clipboard", || {
            let _: () = unsafe { msg_send![&*self.0, releaseGlobally] };
            Ok(())
        });
    }
}

struct Link {
    // Drop `remote` before `delegate` (held weakly by `remote`) and `local` (so `releaseGlobally` runs last).
    remote: Id,
    _delegate: Retained<Applied>,
    applied: Arc<AtomicU64>,
    local: Local,
}

impl Link {
    fn connect(device: &Device) -> Outcome<Self> {
        load(APP_KIT)?;
        load(PLUS)?;
        let listener = class(c"SimPasteboardPlus.SimPasteboardInterfaceListener")?;
        let service: Option<Retained<NSString>> = guard("the clipboard service", || Ok(unsafe { msg_send![listener, machServiceName] }))?;
        let port = device.lookup(&service.map(|name| name.to_string()).unwrap_or_default())?;
        guard("connecting to the clipboard", || unsafe {
            let local = Local(msg_send![class(c"NSPasteboard")?, pasteboardWithUniqueName]);
            let applied = Arc::new(AtomicU64::new(0));
            let delegate = Applied::new(Arc::clone(&applied));
            let remote: Allocated<AnyObject> = msg_send![class(c"SimPasteboardPlus.SimPasteboardInterface")?, alloc];
            let remote: Option<Id> =
                msg_send![remote, initWithConnectingToPort: port.into_name(), managingPasteboard: &*local.0, delegate: &*delegate, delegateQueue: queue()];
            let remote = remote.ok_or_else(|| DriverFailure::engine("the simulator's clipboard refused the connection"))?;
            Ok(Self { remote, _delegate: delegate, applied, local })
        })
    }

    fn changes(&self) -> isize {
        guarded(|| unsafe { msg_send![&*self.local.0, changeCount] })
    }

    fn put(&self, text: &str) -> Outcome<()> {
        guard("writing the clipboard", || unsafe {
            let _: isize = msg_send![&*self.local.0, clearContents];
            let done: Bool = msg_send![&*self.local.0, setString: &*ns(text), forType: &*ns(TEXT)];
            if !done.as_bool() {
                return Err(DriverFailure::engine("this Mac refused the text for the clipboard"));
            }
            let _: () = msg_send![&*self.remote, push];
            Ok(())
        })
    }

    /// Whether the simulator answers with the text. Without an answer, what is read is what was put there just now.
    fn holds(&self, text: &str, call: &Call) -> Outcome<bool> {
        for limit in ANSWERS {
            let pulled = self.pull(limit, call)?;
            if pulled != Pull::None && self.read_after(pulled, call)?.unwrap_or_default() == text {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Asks the simulator for its clipboard, waiting for the delegate's snapshot-applied callback when supported.
    fn pull(&self, limit: Duration, call: &Call) -> Outcome<Pull> {
        let before_applied = self.applied.load(Ordering::Acquire);
        let before_changes = self.changes();
        guard("reading the clipboard", || {
            let _: () = unsafe { msg_send![&*self.remote, pull] };
            Ok(())
        })?;
        // Wait for `simPasteboardDidApplySnapshot:` (all flavors written). Once `changeCount` advances without the optional
        // delegate firing (for example on a future CoreSimulator), allow a `FILLS` grace period and fall back to `Pull::Changed`.
        let mut changed_at: Option<Instant> = None;
        let pulled = call.until(limit, Duration::from_millis(2), || {
            if self.applied.load(Ordering::Acquire) != before_applied {
                return Ok(Some(Pull::Applied));
            }
            if self.changes() != before_changes && changed_at.get_or_insert_with(Instant::now).elapsed() >= FILLS {
                return Ok(Some(Pull::Changed));
            }
            Ok(None)
        })?;
        Ok(pulled.unwrap_or_else(|| if self.changes() != before_changes { Pull::Changed } else { Pull::None }))
    }

    fn read_after(&self, pulled: Pull, call: &Call) -> Outcome<Option<String>> {
        read_after_pull(pulled, call, || self.text())
    }

    fn text(&self) -> Outcome<Option<String>> {
        guard("reading the clipboard", || {
            let text: Option<Retained<NSString>> = unsafe { msg_send![&*self.local.0, stringForType: &*ns(TEXT)] };
            Ok(text.map(|text| text.to_string()))
        })
    }
}

/// Reads text after `pull()`: once `Pull::Applied` fired, all flavors are already written to `local`, so a single read is
/// conclusive even for empty or non-text clipboards. Only `Pull::Changed` (no delegate callback) waits `FILLS`.
fn read_after_pull(pulled: Pull, call: &Call, mut read_text: impl FnMut() -> Outcome<Option<String>>) -> Outcome<Option<String>> {
    match pulled {
        Pull::Applied | Pull::None => read_text(),
        Pull::Changed => call.until(FILLS, Duration::from_millis(2), read_text),
    }
}

/// The simulator can have the text before a call learns that it has. A link can break after its first message, with no error,
/// and then nothing that is pushed over it arrives, so each further push goes over a new one.
fn push_until_taken<L>(
    link: &mut L,
    renew: impl Fn() -> Outcome<L>,
    touched: &AtomicBool,
    call: &Call,
    push: impl Fn(&L) -> Outcome<()>,
    taken: impl Fn(&L) -> Outcome<bool>,
) -> Outcome<()> {
    for tried in 0..LINKS {
        if tried > 0 {
            *link = renew()?;
        }
        change(touched, call, || push(link))?;
        if taken(link)? {
            return Ok(());
        }
    }
    Err(DriverFailure::engine("the simulator's clipboard did not take the text"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;
    use std::cell::{Cell, RefCell};
    use std::sync::atomic::Ordering::SeqCst;

    #[test]
    fn a_text_that_was_pushed_counts_although_reading_it_back_was_cancelled() {
        let (touched, token, pushed) = (AtomicBool::new(false), CancelToken::default(), Cell::new(0));
        let call = Call::new("writeClipboard", Duration::from_secs(60), token.clone());
        let push = |(): &()| {
            pushed.set(pushed.get() + 1);
            Ok(())
        };
        let taken = |(): &()| {
            token.cancel();
            Ok(false)
        };
        let cancelled = push_until_taken(&mut (), || Ok(()), &touched, &call, push, taken);
        assert_eq!(cancelled.expect_err("the call was cancelled").code, DriverErrorCode::Cancelled);
        assert_eq!((touched.load(SeqCst), pushed.get()), (true, 1), "and it is not pushed again");
    }

    #[test]
    fn a_text_that_a_broken_link_lost_goes_over_a_new_one() {
        let (touched, opened, pushed) = (AtomicBool::new(false), Cell::new(0), RefCell::new(Vec::new()));
        let call = Call::new("writeClipboard", Duration::from_secs(60), CancelToken::default());
        let renew = || {
            opened.set(opened.get() + 1);
            Ok(opened.get())
        };
        let push = |link: &i32| {
            pushed.borrow_mut().push(*link);
            Ok(())
        };
        let mut link = 0;
        push_until_taken(&mut link, renew, &touched, &call, push, |link| Ok(*link == 1)).expect("the second link works");
        assert_eq!((link, pushed.take()), (1, vec![0, 1]), "and it is kept for the next call");
        assert!(push_until_taken(&mut link, renew, &touched, &call, push, |_| Ok(false)).is_err());
        assert_eq!(pushed.take(), [1, 2, 3]);
    }

    #[test]
    fn applied_snapshot_reads_once_while_change_only_fallback_waits_for_text() {
        let call = Call::new("readClipboard", Duration::from_secs(5), CancelToken::default());

        let mut applied_reads = 0;
        let none = read_after_pull(Pull::Applied, &call, || {
            applied_reads += 1;
            Ok(None)
        })
        .unwrap();
        assert_eq!((none, applied_reads), (None, 1));

        let mut attempts = 0;
        let delayed = read_after_pull(Pull::Changed, &call, || {
            attempts += 1;
            Ok((attempts >= 3).then(|| "secret".into()))
        })
        .unwrap();
        assert_eq!((delayed.as_deref(), attempts), (Some("secret"), 3));
    }
}
