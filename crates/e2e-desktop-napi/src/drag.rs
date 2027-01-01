//! Shared pointer-drag orchestration backed by `mouse::MouseTracker` and `mouse::waypoints`.
//!
//! Both the macOS and Windows backends run their physical drags through `run_drag`, which reuses
//! the `screen.mouse` tracker, monotonic event numbers, and waypoint interpolation. Once the left
//! mouse button is pressed it is tracked under the caller's `holder` and released before returning
//! (even on cancellation, timeout, or mid-drag error). If posting the release fails, the button
//! stays tracked under `holder` so `releasePointer` can retry releasing it during recovery or
//! test-end cleanup.

use crate::failure::{Failure, Outcome, codes};
use crate::mouse::{self, HeldButton, MouseButton};

/// Phases of a pointer drag checked against the caller's guard (`proceed`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DragPhase {
    /// Before moving the pointer to the start point.
    Move,
    /// After moving to the start point, right before pressing the left button.
    Down,
    /// Before each interpolated drag step (1-based).
    Step(u32),
}

/// Validates that both endpoints of a drag are finite numbers before any window or pointer call runs.
pub(crate) fn validate_points(from: (f64, f64), to: (f64, f64)) -> Outcome<()> {
    if !from.0.is_finite() || !from.1.is_finite() || !to.0.is_finite() || !to.1.is_finite() {
        return Err(Failure::refused(codes::INVALID_ARGS, "drag coordinates must be finite numbers"));
    }
    Ok(())
}

/// Clears `holder` from the shared mouse tracker if it holds no mouse buttons down.
fn clear_if_idle(holder: u32) {
    mouse::with_tracker(|tracker| {
        if tracker.held_all(holder).0.is_empty() {
            tracker.clear_holder(holder);
        }
    });
}

/// Combines a mid-drag failure with the outcome of the mandatory mouse-up cleanup,
/// preserving the original error context and surfacing any failed release.
fn finish_after_error(primary: Failure, release: Outcome<()>) -> Failure {
    match release {
        Ok(()) => primary.delivered(),
        Err(up_failure) => {
            let mut details = match primary.details {
                Some(serde_json::Value::Object(map)) => map,
                _ => serde_json::Map::new(),
            };
            details.insert("buttonStuck".to_string(), serde_json::Value::Bool(true));
            Failure::unconfirmed(primary.code, format!("{}; releasing the mouse button also failed: {}", primary.message, up_failure.message))
                .with_details(serde_json::Value::Object(details))
        }
    }
}

/// Runs a left-button drag from `from` to `to` under `holder` over the backend's `screen.mouse`
/// primitives (`mouse_move`, `post_mouse_down`/`button_down`, `post_mouse_up`/`button_up`):
///
/// 1. `proceed(DragPhase::Move)` -> `emit_move(from)`
/// 2. `proceed(DragPhase::Down)` -> under tracker lock: `still_live`, `PressedGuard::try_enter`,
///    `emit_down(from, event_number)`, and `tracker.press(holder, Left, event_number, from)`
/// 3. `emit_drag_path(&points, held)` across `mouse::waypoints(Some(from), to, None, true)`
/// 4. Under tracker lock: `emit_up(last_point, held)` and `tracker.release_one(...)` ONLY when
///    `emit_up` succeeds; on failure the button stays tracked under `holder` for `releasePointer`.
#[expect(clippy::too_many_arguments, reason = "holder, endpoints, guard callbacks, and backend mouse primitives")]
pub(crate) fn run_drag(
    holder: u32,
    from: (f64, f64),
    to: (f64, f64),
    proceed: &dyn Fn(DragPhase) -> Outcome<()>,
    still_live: &dyn Fn() -> Outcome<()>,
    emit_move: impl FnOnce((f64, f64)) -> Outcome<()>,
    emit_down: impl FnOnce((f64, f64), i64) -> Outcome<()>,
    emit_drag_path: impl FnOnce(&[(f64, f64)], HeldButton) -> Outcome<()>,
    emit_up: impl FnOnce((f64, f64), HeldButton) -> Outcome<()>,
    pause: impl Fn(),
) -> Outcome<()> {
    validate_points(from, to)?;
    if mouse::is_held(holder, MouseButton::Left) {
        return Err(Failure::refused(codes::ACTION_FAILED, "the left mouse button is already down; release it with screen.mouse.up() first"));
    }
    let points = mouse::waypoints(Some(from), to, None, true)?;
    proceed(DragPhase::Move)?;
    emit_move(from)?;
    if let Err(failure) = proceed(DragPhase::Down) {
        clear_if_idle(holder);
        return Err(failure.delivered());
    }
    let (held, _pressed) = mouse::with_tracker(|tracker| -> Outcome<(HeldButton, crate::runs::PressedGuard)> {
        if tracker.is_held(holder, MouseButton::Left) {
            return Err(Failure::delivered(Failure::refused(
                codes::ACTION_FAILED,
                "the left mouse button is already down; release it with screen.mouse.up() first",
            )));
        }
        if let Err(failure) = still_live() {
            if tracker.held_all(holder).0.is_empty() {
                tracker.clear_holder(holder);
            }
            return Err(failure.delivered());
        }
        let Some(pressed) = crate::runs::PressedGuard::try_enter() else {
            if tracker.held_all(holder).0.is_empty() {
                tracker.clear_holder(holder);
            }
            return Err(Failure::delivered(Failure::refused(codes::TIMEOUT, "drag was cancelled")));
        };
        let event_number = tracker.alloc_event_number();
        if let Err(failure) = emit_down(from, event_number) {
            if tracker.held_all(holder).0.is_empty() {
                tracker.clear_holder(holder);
            }
            return Err(failure.delivered());
        }
        tracker.press(holder, MouseButton::Left, event_number, from);
        Ok((HeldButton { button: MouseButton::Left, event_number }, pressed))
    })?;
    pause();

    let drag_outcome = emit_drag_path(&points, held);

    let release_outcome = mouse::with_tracker(|tracker| -> Outcome<bool> {
        let Some(current) = tracker.held_button(holder, MouseButton::Left) else {
            return Ok(false);
        };
        if current != held {
            return Ok(false);
        }
        let release_at = tracker.last_point(holder).unwrap_or(from);
        emit_up(release_at, current)?;
        tracker.release_one(holder, MouseButton::Left, Some(release_at));
        if tracker.held_all(holder).0.is_empty() {
            tracker.clear_holder(holder);
        }
        Ok(true)
    });
    if matches!(release_outcome, Ok(true)) {
        pause();
    }
    let release = release_outcome.map(|_| ());

    match drag_outcome {
        Ok(()) => {
            release.map_err(|up_failure| Failure::unconfirmed(up_failure.code, up_failure.message).with_details(serde_json::json!({ "buttonStuck": true })))
        }
        Err(primary) => Err(finish_after_error(primary, release)),
    }
}

#[cfg(test)]
mod tests {
    use super::{DragPhase, run_drag};
    use crate::failure::{Delivery, Failure, Outcome, codes};
    use crate::mouse::{self, HeldButton, MouseButton};
    use std::cell::RefCell;

    #[derive(Debug, PartialEq)]
    enum Event {
        Move(f64, f64),
        Down((f64, f64), i64),
        Drag((f64, f64), HeldButton),
        Up((f64, f64), HeldButton),
    }

    fn next_holder() -> u32 {
        crate::runs::next_input_id().saturating_add(500_000)
    }

    fn drive_path(
        holder: u32,
        points: &[(f64, f64)],
        held: HeldButton,
        proceed: &dyn Fn(DragPhase) -> Outcome<()>,
        mut on_step: impl FnMut((f64, f64), HeldButton) -> Outcome<()>,
    ) -> Outcome<()> {
        for (index, &point) in points.iter().enumerate() {
            proceed(DragPhase::Step((index + 1) as u32))?;
            mouse::with_tracker(|tracker| -> Outcome<()> {
                if tracker.active_drag(holder) != Some(held) {
                    return Err(Failure::refused(codes::ACTION_FAILED, "released while dragging"));
                }
                on_step(point, held)?;
                tracker.set_last_point(holder, point);
                Ok(())
            })?;
        }
        Ok(())
    }

    #[test]
    fn emits_move_down_shared_waypoints_and_up_with_matching_event_number() {
        let holder = next_holder();
        let log = RefCell::new(Vec::new());
        let expected_points = mouse::waypoints(Some((10.0, 20.0)), (110.0, 120.0), None, true).unwrap();
        let proceed = |_: DragPhase| Ok(());
        run_drag(
            holder,
            (10.0, 20.0),
            (110.0, 120.0),
            &proceed,
            &|| Ok(()),
            |point| {
                mouse::with_tracker(|tracker| tracker.set_last_point(holder, point));
                log.borrow_mut().push(Event::Move(point.0, point.1));
                Ok(())
            },
            |point, event_number| {
                log.borrow_mut().push(Event::Down(point, event_number));
                Ok(())
            },
            |points, held| {
                drive_path(holder, points, held, &proceed, |point, held| {
                    log.borrow_mut().push(Event::Drag(point, held));
                    Ok(())
                })
            },
            |point, held| {
                log.borrow_mut().push(Event::Up(point, held));
                Ok(())
            },
            || {},
        )
        .expect("drag succeeds");

        let events = log.borrow();
        assert_eq!(events.len(), 3 + expected_points.len());
        assert_eq!(events[0], Event::Move(10.0, 20.0));
        let Event::Down((10.0, 20.0), event_number) = events[1] else {
            panic!("expected Down at (10, 20), got {:?}", events[1]);
        };
        let expected_held = HeldButton { button: MouseButton::Left, event_number };
        for (index, &pt) in expected_points.iter().enumerate() {
            assert_eq!(events[2 + index], Event::Drag(pt, expected_held));
        }
        assert_eq!(events.last(), Some(&Event::Up((110.0, 120.0), expected_held)));
        assert!(!mouse::is_held(holder, MouseButton::Left));
        assert_eq!(mouse::snapshot(holder), (None, None));
    }

    #[test]
    fn refuses_non_finite_coordinates_before_sending_anything() {
        let holder = next_holder();
        let log = RefCell::new(Vec::new());
        for (from, to) in [((f64::NAN, 0.0), (10.0, 10.0)), ((0.0, 0.0), (f64::INFINITY, 10.0)), ((0.0, f64::NEG_INFINITY), (10.0, 10.0))] {
            let err = run_drag(
                holder,
                from,
                to,
                &|_| Ok(()),
                &|| Ok(()),
                |(x, y)| {
                    log.borrow_mut().push(Event::Move(x, y));
                    Ok(())
                },
                |pt, n| {
                    log.borrow_mut().push(Event::Down(pt, n));
                    Ok(())
                },
                |_, _| Ok(()),
                |pt, held| {
                    log.borrow_mut().push(Event::Up(pt, held));
                    Ok(())
                },
                || {},
            )
            .expect_err("non-finite coordinates refused");
            assert_eq!((err.code, err.delivery), (codes::INVALID_ARGS, Delivery::NotDelivered));
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn sends_nothing_when_cancelled_before_move_and_does_not_press_when_cancelled_before_down() {
        let holder = next_holder();
        let log = RefCell::new(Vec::new());
        let before_move = run_drag(
            holder,
            (0.0, 0.0),
            (10.0, 10.0),
            &|phase| if phase == DragPhase::Move { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            &|| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |_, _| Ok(()),
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect_err("cancelled before move");
        assert_eq!((before_move.code, before_move.delivery), (codes::TIMEOUT, Delivery::NotDelivered));
        assert!(log.borrow().is_empty());

        let before_down = run_drag(
            holder,
            (5.0, 6.0),
            (15.0, 16.0),
            &|phase| if phase == DragPhase::Down { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) },
            &|| Ok(()),
            |(x, y)| {
                mouse::with_tracker(|tracker| tracker.set_last_point(holder, (x, y)));
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |_, _| Ok(()),
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect_err("cancelled before down");
        assert_eq!((before_down.code, before_down.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert_eq!(*log.borrow(), vec![Event::Move(5.0, 6.0)]);
        assert_eq!(mouse::snapshot(holder), (None, None));
    }

    #[test]
    fn always_releases_mouse_up_at_last_reached_point_when_cancelled_or_errored_mid_drag() {
        let holder = next_holder();
        // Cancelled on step 1: releases at the start point.
        let log = RefCell::new(Vec::new());
        let proceed_step1 = |phase: DragPhase| if phase == DragPhase::Step(1) { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) };
        let err = run_drag(
            holder,
            (10.0, 20.0),
            (110.0, 120.0),
            &proceed_step1,
            &|| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |points, held| {
                drive_path(holder, points, held, &proceed_step1, |pt, held| {
                    log.borrow_mut().push(Event::Drag(pt, held));
                    Ok(())
                })
            },
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect_err("cancelled on step 1");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        let events = log.borrow();
        let Event::Down((10.0, 20.0), n1) = events[1] else { panic!("expected Down") };
        assert_eq!(
            *events,
            vec![Event::Move(10.0, 20.0), Event::Down((10.0, 20.0), n1), Event::Up((10.0, 20.0), HeldButton { button: MouseButton::Left, event_number: n1 })]
        );
        drop(events);
        assert!(!mouse::is_held(holder, MouseButton::Left));

        // Cancelled on step 3: releases at step 2's reached position.
        log.borrow_mut().clear();
        let expected = mouse::waypoints(Some((10.0, 20.0)), (210.0, 220.0), None, true).unwrap();
        let proceed_step3 = |phase: DragPhase| if phase == DragPhase::Step(3) { Err(Failure::refused(codes::TIMEOUT, "timed out")) } else { Ok(()) };
        let err = run_drag(
            holder,
            (10.0, 20.0),
            (210.0, 220.0),
            &proceed_step3,
            &|| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |points, held| {
                drive_path(holder, points, held, &proceed_step3, |pt, held| {
                    log.borrow_mut().push(Event::Drag(pt, held));
                    Ok(())
                })
            },
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect_err("cancelled on step 3");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        let events = log.borrow();
        let Event::Down((10.0, 20.0), n2) = events[1] else { panic!("expected Down") };
        let held2 = HeldButton { button: MouseButton::Left, event_number: n2 };
        assert_eq!(
            *events,
            vec![
                Event::Move(10.0, 20.0),
                Event::Down((10.0, 20.0), n2),
                Event::Drag(expected[0], held2),
                Event::Drag(expected[1], held2),
                Event::Up(expected[1], held2)
            ]
        );
        assert!(!mouse::is_held(holder, MouseButton::Left));
    }

    #[test]
    fn keeps_stuck_button_in_mouse_tracker_when_release_fails_so_cleanup_can_retry() {
        // Case 1: release fails during mid-drag cancel cleanup.
        let holder1 = next_holder();
        let proceed = |phase: DragPhase| if phase == DragPhase::Step(2) { Err(Failure::refused(codes::TIMEOUT, "cancelled")) } else { Ok(()) };
        let expected = mouse::waypoints(Some((0.0, 0.0)), (100.0, 0.0), None, true).unwrap();
        let captured_event_number = RefCell::new(None);
        let err = run_drag(
            holder1,
            (0.0, 0.0),
            (100.0, 0.0),
            &proceed,
            &|| Ok(()),
            |_| Ok(()),
            |_, n| {
                *captured_event_number.borrow_mut() = Some(n);
                Ok(())
            },
            |points, held| drive_path(holder1, points, held, &proceed, |_, _| Ok(())),
            |_, _| Err(Failure::refused(codes::INTERNAL, "SendInput refused")),
            || {},
        )
        .expect_err("step cancel with failing mouse-up");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert!(err.message.contains("cancelled"), "missing primary cause: {}", err.message);
        assert!(err.message.contains("SendInput refused"), "missing release failure: {}", err.message);
        assert_eq!(err.details, Some(serde_json::json!({ "buttonStuck": true })));

        let event_number = captured_event_number.borrow().expect("down ran");
        let (held, last_point) = mouse::with_tracker(|tracker| tracker.held_all(holder1));
        assert_eq!(held, vec![HeldButton { button: MouseButton::Left, event_number }]);
        assert_eq!(last_point, Some(expected[0]));

        // Simulate release_pointer retry succeeding later: clears holder cleanly.
        mouse::with_tracker(|tracker| {
            assert_eq!(tracker.release_one(holder1, MouseButton::Left, last_point), Some(HeldButton { button: MouseButton::Left, event_number }));
            tracker.clear_holder(holder1);
        });
        assert!(!mouse::is_held(holder1, MouseButton::Left));

        // Case 2: release fails at the end of an otherwise completed drag.
        let holder2 = next_holder();
        let ok_proceed = |_: DragPhase| Ok(());
        let err = run_drag(
            holder2,
            (10.0, 20.0),
            (90.0, 40.0),
            &ok_proceed,
            &|| Ok(()),
            |_| Ok(()),
            |_, _| Ok(()),
            |points, held| drive_path(holder2, points, held, &ok_proceed, |_, _| Ok(())),
            |_, _| Err(Failure::refused(codes::INTERNAL, "up event failed")),
            || {},
        )
        .expect_err("final mouse-up failed");
        assert_eq!((err.code, err.delivery), (codes::INTERNAL, Delivery::Unknown));
        assert_eq!(err.details, Some(serde_json::json!({ "buttonStuck": true })));
        let (held2, last2) = mouse::with_tracker(|tracker| tracker.held_all(holder2));
        assert_eq!(held2.len(), 1);
        assert_eq!(held2[0].button, MouseButton::Left);
        assert_eq!(last2, Some((90.0, 40.0)));
        mouse::with_tracker(|tracker| tracker.clear_holder(holder2));
    }

    #[test]
    fn skips_mouse_down_when_cancelled_between_down_check_and_pressed_guard() {
        let holder = next_holder();
        let id = 1_000_105;
        let _run = crate::runs::TypingRun::start(Some(id));
        let log = RefCell::new(Vec::new());
        let err = run_drag(
            holder,
            (5.0, 6.0),
            (15.0, 16.0),
            &|phase| {
                if phase == DragPhase::Down {
                    crate::runs::cancel_input(id);
                }
                Ok(())
            },
            &|| Ok(()),
            |(x, y)| {
                mouse::with_tracker(|tracker| tracker.set_last_point(holder, (x, y)));
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |_, _| Ok(()),
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect_err("cancelled before entering pressed guard");
        assert_eq!((err.code, err.delivery), (codes::TIMEOUT, Delivery::Unknown));
        assert!(!crate::runs::input_pressed(id));
        assert!(!mouse::is_held(holder, MouseButton::Left));
        assert_eq!(mouse::snapshot(holder), (None, None));
        assert_eq!(*log.borrow(), vec![Event::Move(5.0, 6.0)]);
    }

    #[test]
    fn handles_zero_distance_drag_cleanly_using_single_waypoint() {
        let holder = next_holder();
        let log = RefCell::new(Vec::new());
        let proceed = |_: DragPhase| Ok(());
        run_drag(
            holder,
            (25.0, 35.0),
            (25.0, 35.0),
            &proceed,
            &|| Ok(()),
            |(x, y)| {
                log.borrow_mut().push(Event::Move(x, y));
                Ok(())
            },
            |pt, n| {
                log.borrow_mut().push(Event::Down(pt, n));
                Ok(())
            },
            |points, held| {
                drive_path(holder, points, held, &proceed, |pt, held| {
                    log.borrow_mut().push(Event::Drag(pt, held));
                    Ok(())
                })
            },
            |pt, held| {
                log.borrow_mut().push(Event::Up(pt, held));
                Ok(())
            },
            || {},
        )
        .expect("zero-distance drag succeeds");
        let events = log.borrow();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0], Event::Move(25.0, 35.0));
        let Event::Down((25.0, 35.0), n) = events[1] else { panic!("expected Down") };
        let held = HeldButton { button: MouseButton::Left, event_number: n };
        assert_eq!(events[2], Event::Drag((25.0, 35.0), held));
        assert_eq!(events[3], Event::Up((25.0, 35.0), held));
        assert!(!mouse::is_held(holder, MouseButton::Left));
    }
}
