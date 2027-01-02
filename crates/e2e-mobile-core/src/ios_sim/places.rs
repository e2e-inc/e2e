//! Which elements of an app were just set on their way, told from where each look at the screen found them.
//!
//! UIKit drops a touch on a view while a plain animation moves it, and lists the view where it will end up all the while. So
//! such a view is seen to jump there once, and nothing else tells it from one that stays.

use super::tree::Element;
use crate::types::Rect;
use std::collections::HashMap;
use std::time::Instant;

/// An element that was found somewhere else this many looks in a row does not jump. A list that coasts and a control that the
/// app moves frame by frame do that, and take touches. One that is put on the screen and then set on its way jumps twice.
const RUNS: u32 = 3;

/// When the last look was, and where it found the elements. The first look says nothing of what moved.
#[derive(Default)]
pub struct Places(Option<(Instant, Vec<Place>)>);

struct Place {
    address: String,
    class: String,
    /// Its identifier, or its label when it has none.
    name: String,
    frame: Rect,
    jumped: Option<Jump>,
}

#[derive(Clone, Copy)]
struct Jump {
    /// The first look that found the element where it is.
    at: Instant,
    /// How many looks in a row found it somewhere else, up to that one.
    in_a_row: u32,
}

/// Whether an element is still where it was. One that grows with its text keeps an edge or its middle in place.
fn stays(was: &Rect, is: &Rect) -> bool {
    let holds = |was: (f64, f64), is: (f64, f64)| {
        let moved = [is.0 - was.0, is.0 + is.1 / 2.0 - was.0 - was.1 / 2.0, is.0 + is.1 - was.0 - was.1];
        moved.iter().any(|moved| moved.abs() <= 0.5)
    };
    holds((was.x, was.width), (is.x, is.width)) && holds((was.y, was.height), (is.y, is.height))
}

fn name(element: &Element) -> &str {
    if element.identifier.is_empty() { &element.label } else { &element.identifier }
}

/// What an element is known by when its app makes it anew, as a list does with its rows.
fn looks<'a>(class: &'a str, name: &'a str, frame: &Rect) -> (&'a str, &'a str, [u64; 4]) {
    (class, name, [frame.x, frame.y, frame.width, frame.height].map(f64::to_bits))
}

impl Places {
    /// Takes what a look found.
    pub fn note(&mut self, elements: &[Element], now: Instant) {
        let place = |element: &Element, jumped| Place {
            address: element.address.clone(),
            class: element.class.clone(),
            name: name(element).into(),
            frame: element.frame,
            jumped,
        };
        let Some((last, before)) = self.0.take() else {
            self.0 = Some((now, elements.iter().map(|element| place(element, None)).collect()));
            return;
        };
        let known: HashMap<_, _> = before.iter().filter(|was| !was.address.is_empty()).map(|was| (was.address.as_str(), was)).collect();
        let alike: HashMap<_, _> = before.iter().map(|was| (looks(&was.class, &was.name, &was.frame), was)).collect();
        let jumped = |element: &Element| {
            // Without an address nothing tells one that runs from one that jumped.
            if element.address.is_empty() {
                return None;
            }
            let same = known.get(element.address.as_str());
            let there = match same {
                Some(was) => Some(was).filter(|was| stays(&was.frame, &element.frame)),
                None => alike.get(&looks(&element.class, name(element), &element.frame)),
            };
            match there {
                Some(was) => was.jumped,
                None => {
                    let in_a_row = same.and_then(|was| was.jumped).filter(|jump| jump.at == last).map_or(0, |jump| jump.in_a_row);
                    Some(Jump { at: now, in_a_row: in_a_row.saturating_add(1) })
                }
            }
        };
        self.0 = Some((now, elements.iter().map(|element| place(element, jumped(element))).collect()));
    }

    /// Forgets where everything was, as after a finger moved it or the device turned.
    pub fn forget(&mut self) {
        self.0 = None;
    }

    /// When the element at this position of the last look jumped to where it is, unless it was there all along or runs.
    pub fn jumped(&self, at: usize, element: &Element) -> Option<Instant> {
        let (_, places) = self.0.as_ref()?;
        let place = places.get(at).filter(|place| place.frame == element.frame && place.address == element.address)?;
        place.jumped.filter(|jump| jump.in_a_row < RUNS).map(|jump| jump.at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn button(address: &str, identifier: &str, frame: [f64; 4]) -> Element {
        let [x, y, width, height] = frame;
        Element { class: "UIButton".into(), address: address.into(), identifier: identifier.into(), frame: Rect { x, y, width, height }, ..Element::default() }
    }

    /// Takes one look each 100 ms and answers after how many milliseconds the last of them says that its element jumped.
    fn jumped(looks: &[Element]) -> Option<u128> {
        let start = Instant::now();
        let mut places = Places::default();
        for (look, element) in looks.iter().enumerate() {
            places.note(std::slice::from_ref(element), start + Duration::from_millis(100) * look as u32);
        }
        places.jumped(0, looks.last()?).map(|at| (at - start).as_millis())
    }

    #[test]
    fn a_control_that_was_just_set_on_its_way_jumped_and_one_that_stays_or_runs_did_not() {
        let at = |x: f64| button("0x1", "next", [x, 420.0, 120.0, 48.0]);
        assert_eq!(jumped(&[at(20.0)]), None, "the first look says nothing of what moved");
        assert_eq!(jumped(&[at(20.0), at(20.0)]), None);
        assert_eq!(jumped(&[at(20.0), at(230.0)]), Some(100));
        assert_eq!(jumped(&[at(20.0), at(230.0), at(230.0), at(230.0)]), Some(100), "it is listed where it ends up all the while");
        assert_eq!(jumped(&[at(20.0), at(230.0), at(230.0), at(20.0)]), Some(300), "it slides back");
        let there_and_back = [at(20.0), at(230.0), at(230.0), at(20.0), at(20.0), at(230.0), at(230.0)];
        assert_eq!(jumped(&there_and_back), Some(500), "each slide is one of its own");
        assert_eq!(jumped(&[at(20.0), at(-120.0), at(230.0), at(230.0)]), Some(200), "it was put beside the screen first");
        assert_eq!(jumped(&[at(20.0), at(30.0), at(40.0), at(50.0)]), None, "the app moves it frame by frame");
        assert_eq!(jumped(&[at(20.0), at(30.0), at(40.0), at(50.0), at(50.0)]), None, "and is done");
    }

    #[test]
    fn a_control_that_comes_jumps_and_one_that_is_made_anew_in_its_place_does_not() {
        let (spinner, next) = (button("0x1", "", [180.0, 80.0, 20.0, 20.0]), button("0x2", "next", [20.0, 420.0, 120.0, 48.0]));
        assert_eq!(jumped(&[spinner, next.clone()]), Some(100));
        assert_eq!(jumped(&[next.clone(), Element { address: "0x3".into(), ..next.clone() }]), None, "a list made its row again");
        let other = Element { address: "0x3".into(), identifier: "other".into(), ..next.clone() };
        assert_eq!(jumped(&[next, other]), Some(100), "another one took its place");
        let nameless = |x: f64| button("", "next", [x, 420.0, 120.0, 48.0]);
        assert_eq!(jumped(&[nameless(20.0), nameless(230.0)]), None, "the system does not say which one it is");
    }

    #[test]
    fn rows_without_an_identifier_that_slide_down_by_one_jumped() {
        let row = |address: &str, label: &str, y: f64| Element { label: label.into(), ..button(address, "", [0.0, y, 390.0, 44.0]) };
        let mut places = Places::default();
        places.note(&[row("0x1", "Milk", 0.0), row("0x2", "Eggs", 44.0)], Instant::now());
        let after = [row("0x3", "Bread", 0.0), row("0x1", "Milk", 44.0), row("0x2", "Eggs", 88.0)];
        places.note(&after, Instant::now());
        assert!(after.iter().enumerate().all(|(at, row)| places.jumped(at, row).is_some()));
    }

    #[test]
    fn a_button_that_slides_to_where_one_of_the_same_name_was_jumped() {
        let delete = |address: &str, y: f64| button(address, "delete", [300.0, y, 80.0, 44.0]);
        let mut places = Places::default();
        places.note(&[delete("0x1", 0.0), delete("0x2", 44.0)], Instant::now());
        let after = [delete("0x2", 0.0)];
        places.note(&after, Instant::now());
        assert!(places.jumped(0, &after[0]).is_some());
    }

    #[test]
    fn a_control_that_grows_with_its_text_stays() {
        let wide = |x: f64, width: f64| button("0x1", "count", [x, 420.0, width, 48.0]);
        assert_eq!(jumped(&[wide(100.0, 40.0), wide(100.0, 50.0)]), None, "its left edge stays");
        assert_eq!(jumped(&[wide(100.0, 40.0), wide(95.0, 50.0)]), None, "its middle does");
        assert_eq!(jumped(&[wide(100.0, 40.0), wide(90.0, 50.0)]), None, "its right edge does");
        assert_eq!(jumped(&[wide(100.0, 40.0), wide(120.0, 50.0)]), Some(100));
    }

    #[test]
    fn what_a_finger_moved_did_not_jump() {
        let (start, at) = (Instant::now(), |y: f64| [button("0x1", "row", [0.0, y, 390.0, 44.0])]);
        let mut places = Places::default();
        places.note(&at(600.0), start);
        places.forget();
        places.note(&at(200.0), start + Duration::from_millis(100));
        assert_eq!(places.jumped(0, &at(200.0)[0]), None);
    }
}
