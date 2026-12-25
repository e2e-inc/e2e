//! The driver of `@e2e-dev/mobile-experimental`, with no Node in it: the wire types the
//! engine reads (`types`), the sessions and the trait every backend implements
//! (`driver`), the budget and cancellation of one call (`call`), and what
//! the backends share (`settle`, `typing`, `ios_tree`). `e2e-mobile-napi` exposes it.
//!
//! Each backend owns its module: `ios_sim` drives simulators in process,
//! `ios_xctest` drives an iPhone or iPad through an XCTest runner, and
//! `android` drives emulators and phones over ADB.

pub mod android;
pub mod call;
pub mod driver;
#[cfg(target_os = "macos")]
mod facing;
pub mod ios_sim;
#[cfg(target_os = "macos")]
mod ios_tree;
pub mod ios_xctest;
pub mod settle;
pub mod types;
#[cfg(unix)]
mod typing;

pub use call::{Call, CancelToken};
pub use driver::{Backends, Claim, MobileBackend, MobileSession, OpenedSession, Owner, SessionManager, Ticket};
pub use types::{DriverErrorCode, DriverFailure, Outcome};
