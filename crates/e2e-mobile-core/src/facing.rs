//! Where SpringBoard's elements are when an iOS device is turned, for each way to read them.

use crate::types::{Orientation, Rect, ViewportSize};

/// A frame of the screen held upright, where the user sees it.
fn facing_user(frame: Rect, orientation: Orientation, size: ViewportSize) -> Rect {
    let Rect { x, y, width, height } = frame;
    match orientation {
        Orientation::Portrait => frame,
        Orientation::PortraitUpsideDown => Rect { x: size.width - x - width, y: size.height - y - height, ..frame },
        Orientation::LandscapeLeft => Rect { x: y, y: size.width - x - width, width: height, height: width },
        Orientation::LandscapeRight => Rect { x: size.height - y - height, y: x, width: height, height: width },
    }
}

/// Turns the frames of SpringBoard into the interface's, as an app's are. They come in the order of the tree, with their
/// depth. A system alert is drawn as the app below it is turned, but its window may be listed as on the screen held upright.
/// Each window that fills the screen shows by its shape which it is: iOS turns the application above them, and the home
/// screen of an iPad, apart from the rest. Upside down, which only an iPad turns, every window is listed as on the screen held
/// upright, and its shape does not tell.
pub fn face_user<'a>(frames: impl Iterator<Item = (u32, &'a mut Rect)>, orientation: Orientation, upright: ViewportSize) {
    match orientation {
        Orientation::Portrait => return,
        Orientation::PortraitUpsideDown => return frames.for_each(|(_, frame)| *frame = facing_user(*frame, orientation, upright)),
        Orientation::LandscapeLeft | Orientation::LandscapeRight => {}
    }
    // Some windows are listed in pixels, so what counts is the proportion.
    let shaped = |frame: &Rect, width: f64, height: f64| !frame.is_empty() && (frame.width * height / (frame.height * width) - 1.0).abs() < 0.01;
    let mut turn = false;
    for (depth, frame) in frames {
        if depth <= 1 {
            turn = shaped(frame, upright.width, upright.height) || turn && !shaped(frame, upright.height, upright.width);
        }
        if turn {
            *frame = facing_user(*frame, orientation, upright);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upside_down_every_window_is_turned_whatever_its_shape() {
        let upright = ViewportSize { width: 1032.0, height: 1376.0 };
        let rect = |[x, y, width, height]: [f64; 4]| Rect { x, y, width, height };
        let mut frames =
            [(0, [0.0, 0.0, 1032.0, 1376.0]), (1, [0.0, 0.0, 1376.0, 1032.0]), (3, [372.0, 573.0, 140.0, 48.0])].map(|(depth, frame)| (depth, rect(frame)));
        face_user(frames.iter_mut().map(|(depth, frame)| (*depth, frame)), Orientation::PortraitUpsideDown, upright);
        assert_eq!((frames[0].1, frames[2].1), (rect([0.0, 0.0, 1032.0, 1376.0]), rect([520.0, 755.0, 140.0, 48.0])));
    }

    mod props {
        use super::*;
        use proptest::prelude::*;

        proptest! {
            #![proptest_config(ProptestConfig { cases: 128, failure_persistence: None, ..ProptestConfig::default() })]

            #[test]
            fn facing_user_preserves_area_and_satisfies_group_laws(
                w in 100.0f64..=1200.0,
                h in 100.0f64..=1600.0,
                x in 0.0f64..=400.0,
                y in 0.0f64..=600.0,
                rw in 1.0f64..=200.0,
                rh in 1.0f64..=200.0,
            ) {
                let size = ViewportSize { width: w, height: h };
                let frame = Rect { x, y, width: rw, height: rh };
                for orientation in [Orientation::Portrait, Orientation::PortraitUpsideDown, Orientation::LandscapeLeft, Orientation::LandscapeRight] {
                    let turned = facing_user(frame, orientation, size);
                    prop_assert!((turned.area() - frame.area()).abs() < 1e-6);
                }
                let twice = facing_user(facing_user(frame, Orientation::PortraitUpsideDown, size), Orientation::PortraitUpsideDown, size);
                prop_assert!((twice.x - frame.x).abs() < 1e-9 && (twice.y - frame.y).abs() < 1e-9);
                let left = facing_user(frame, Orientation::LandscapeLeft, size);
                let round_trip = facing_user(left, Orientation::LandscapeRight, ViewportSize { width: h, height: w });
                prop_assert!((round_trip.x - frame.x).abs() < 1e-9 && (round_trip.y - frame.y).abs() < 1e-9);
            }
        }
    }
}
