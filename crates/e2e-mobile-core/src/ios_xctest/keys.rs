//! The keys of the keyboard on the screen, for text that is typed the way a finger types it.
//!
//! iOS takes the keys that XCTest sends for those of a hardware keyboard. On a physical iPhone it puts its own keyboard
//! away while they come and brings it back a moment later, which an app sees as its keyboard closing, and it drops keys
//! that come while a field hands the focus on. A tap on a key of the keyboard does neither.

use crate::types::{KeyboardInfo, Point, RawNode, RawSnapshot};

/// A key as the keyboard showed it: where it is, and the two texts that tell it from whatever else may be there by the
/// time it is tapped.
#[derive(Debug, Clone, PartialEq)]
pub struct Keycap {
    pub at: Point,
    pub label: String,
    pub identifier: String,
}

/// What gets one character typed.
#[derive(Debug, PartialEq)]
pub enum Press {
    /// A tap on this key types it.
    Key(Keycap),
    /// A tap on the first key shows other keys, which may have it. That key looks the same whichever keys are up, so the
    /// second is one that types a character now: the tap is for the keys that have it.
    Plane(Keycap, Option<Keycap>),
    /// The keyboard has no key for it, or is not up.
    Missing,
}

/// Whether the keys stay as they are after one of them typed this: a capital lowers the letters again, and a space or a
/// mark can bring them back or raise them.
pub fn keeps_keys(typed: char) -> bool {
    typed.is_ascii_lowercase() || typed.is_ascii_digit()
}

/// When the keyboard of a field raises its capitals by itself, as far as what it showed says. iOS does not say which of
/// these a field asked for, and a tap on shift lowers capitals that are up already.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub enum Raises {
    /// At any letter.
    #[default]
    Unknown,
    /// At the start of a word or of a sentence at most.
    AtStarts,
    Never,
}

impl Raises {
    /// What is known once the keyboard shows the keys of `screen` with no tap on shift since the last character. The one
    /// of a field that raises any capitals has them up while the field is `empty`, and one that raises them for every
    /// letter has them up behind a letter. One that raises them where it was not known to is known for nothing any more.
    pub fn learn(self, screen: &RawSnapshot, empty: bool, last: Option<char>) -> Self {
        match (capitals(screen), last) {
            (Some(false), None) if empty => Self::Never,
            (Some(false), Some(last)) if self == Self::Unknown && last.is_ascii_alphabetic() => Self::AtStarts,
            // The keyboard shows a capital that it typed for a moment longer.
            (Some(true), Some('A'..='Z')) => self,
            (Some(true), Some(' ')) if self == Self::AtStarts => self,
            (Some(true), _) => Self::Unknown,
            _ => self,
        }
    }
}

/// The letter from a to z that a key types, as it shows it.
fn letter(node: &RawNode) -> Option<char> {
    let mut label = node.label.as_deref().filter(|_| node.on_keyboard && node.role == "Key")?.chars();
    label.next().filter(|letter| label.next().is_none() && letter.is_ascii_alphabetic())
}

/// Whether the letters that show are capitals, and `None` while none show.
fn capitals(screen: &RawSnapshot) -> Option<bool> {
    screen.nodes.iter().find_map(letter).map(|letter| letter.is_ascii_uppercase())
}

/// Whether iOS is about to put another word in the place of the one a text ends with, and `None` while the bar above the
/// keys has yet to catch up with the last key. The bar offers the word as it was typed, in quotes, beside what iOS would
/// make of it, and the one that is selected goes into the field when a space follows or the field loses the focus.
pub fn replaces_last_word(screen: &RawSnapshot, text: &str) -> Option<bool> {
    let offered = offered(screen);
    if offered.iter().any(|word| word.selected) {
        return Some(true);
    }
    let in_word = |char: char| char.is_alphanumeric() || matches!(char, '\'' | '\u{2019}');
    let word = text.rsplit(|char| !in_word(char)).next().unwrap_or_default();
    let quoted = format!("\u{201c}{word}\u{201d}");
    // A keyboard with no bar offers nothing, and one that quotes the word has nothing else to make of it.
    (offered.is_empty() || offered.iter().any(|offer| offer.label.as_deref() == Some(quoted.as_str()))).then_some(false)
}

/// The marks that an English keyboard has behind its digits, and not beside them.
const BEHIND_DIGITS: &str = "[]{}#%^*+=_\\|~<>";

/// How many keys a text takes on a keyboard like the English one of iOS, which is what there is to go by before a key
/// is tapped: lowercase letters in front, capitals behind shift, the digits with most marks behind a key, and the other
/// marks behind those. A space brings the letters back. `None` for a text with a character that such a keyboard has no
/// key for. `letters` are the ones that the keys in view have beside a to z.
///
/// A keyboard that shows capitals where the text has a small letter takes a tap more than this says.
pub fn taps(text: &str, letters: &str) -> Option<u32> {
    let mut taps = 0;
    // The keys that show: 0 the letters, 1 the digits, 2 the marks behind them.
    let mut shown = 0u32;
    for typed in text.chars() {
        let (wanted, shift) = match typed {
            'a'..='z' => (0, 0),
            'A'..='Z' => (0, 1),
            '0'..='9' => (1, 0),
            ' ' | '\n' | '\u{8}' => (shown, 0),
            mark if mark.is_ascii_punctuation() => (if BEHIND_DIGITS.contains(mark) { 2 } else { 1 }, 0),
            small if letters.contains(small) => (0, 0),
            capital if capital.to_lowercase().all(|small| small != capital && letters.contains(small)) => (0, 1),
            _ => return None,
        };
        // One key leads from either kind of marks back to the letters.
        let moves = if wanted == 0 { shown.min(1) } else { shown.abs_diff(wanted) };
        taps += 1 + moves + shift;
        shown = if typed == ' ' { 0 } else { wanted };
    }
    Some(taps)
}

/// The letters beside a to z that the keys in view type, in lowercase.
fn own_letters(screen: &RawSnapshot) -> String {
    let typed = |node: &RawNode| {
        let mut label = node.label.as_deref().filter(|_| node.on_keyboard && node.role == "Key")?.chars();
        let letter = label.next().filter(|letter| label.next().is_none() && letter.is_alphabetic() && !letter.is_ascii())?;
        Some(letter.to_lowercase())
    };
    screen.nodes.iter().filter_map(typed).flatten().collect()
}

/// The buttons that the keyboard has above its keys, one for each word it offers.
fn bar(screen: &RawSnapshot) -> Vec<&RawNode> {
    let is_key = |node: &&RawNode| node.on_keyboard && node.role == "Key" && !node.rect.is_empty();
    let Some(top) = screen.nodes.iter().filter(is_key).map(|key| key.rect.y).reduce(f64::min) else { return Vec::new() };
    let above = |node: &&RawNode| node.on_keyboard && node.role == "Button" && !node.rect.is_empty() && node.rect.center().y < top;
    screen.nodes.iter().filter(above).collect()
}

/// The words that the keyboard offers above its keys. A button of the bar that has no word has nothing on it.
fn offered(screen: &RawSnapshot) -> Vec<&RawNode> {
    bar(screen).into_iter().filter(|word| word.label.as_deref().is_some_and(|word| !word.is_empty())).collect()
}

/// Whether iOS may make another text of letters that these keys type behind `before`, which is what the field holds.
///
/// It offers its words above the keys of a field that it corrects, from before the first key: `I`, `The` and `I’m` over
/// an empty one on the test iPhone. A field that it does not correct has the same buttons with nothing on them, or no
/// bar at all. So has one that it corrects while its text ends in a digit, which leaves iOS no word to offer: the
/// buttons with nothing on them tell the two apart only in a field that is empty or ends in a letter.
fn may_correct(screen: &RawSnapshot, before: &str) -> bool {
    let bar = bar(screen);
    let after_word = before.chars().next_back().is_none_or(char::is_alphabetic);
    !offered(screen).is_empty() || !(bar.is_empty() || after_word)
}

/// Whether the keys of the screen are the ones to type a text with behind what the field holds. The runner types any
/// other, which a physical iPhone puts its keyboard away for.
///
/// A tap on a key is what a finger does, and iOS corrects what it types as it does for a person. So a text with a letter
/// in it goes to those keys only where iOS corrects nothing (`may_correct`). Each key is a tap of its own, so a text of
/// more than `most` of them goes to the runner too, and so does one with a character that the keyboard has no key for.
pub fn suit(screen: &RawSnapshot, text: &str, before: &str, most: u32) -> bool {
    if !matches!(screen.keyboard, KeyboardInfo::Visible { .. }) {
        return false;
    }
    let corrected = text.chars().any(char::is_alphabetic) && may_correct(screen, before);
    !corrected && taps(text, &own_letters(screen)).is_some_and(|taps| taps <= most)
}

/// The next tap for a character. A key says what it types in its label. The ones that do something else have an
/// identifier that no language changes.
pub fn press(screen: &RawSnapshot, wanted: char) -> Press {
    let KeyboardInfo::Visible { frame } = screen.keyboard else { return Press::Missing };
    let shown = |node: &&RawNode| {
        node.on_keyboard && node.enabled && matches!(node.role.as_str(), "Key" | "Button") && !node.rect.is_empty() && frame.contains(node.rect.center())
    };
    let keys: Vec<&RawNode> = screen.nodes.iter().filter(shown).collect();
    let named = |name: &str| keys.iter().find(|key| key.identifier.as_deref() == Some(name));
    let at =
        |key: &&RawNode| Keycap { at: key.rect.center(), label: key.label.clone().unwrap_or_default(), identifier: key.identifier.clone().unwrap_or_default() };
    let function = match wanted {
        ' ' => Some("space"),
        '\n' => Some("Return"),
        '\u{8}' => Some("delete"),
        _ => None,
    };
    if let Some(name) = function {
        // A pad of digits calls its key `Delete` and gives it no identifier.
        let key = named(name).or_else(|| keys.iter().find(|key| key.label.as_deref().is_some_and(|label| label.eq_ignore_ascii_case(name))));
        return key.map_or(Press::Missing, |key| Press::Key(at(key)));
    }
    let mut text = [0; 4];
    let text: &str = wanted.encode_utf8(&mut text);
    // A suggestion above the keys is a button, and may read like the key for a word of one letter.
    let typing: Vec<&RawNode> = keys.iter().copied().filter(|key| key.role == "Key").collect();
    let types = |key: &&&RawNode| key.label.as_deref() == Some(text);
    if let Some(key) = typing.iter().find(types) {
        return Press::Key(at(key));
    }
    let one = |key: &&&RawNode| key.label.as_deref().is_some_and(|label| label.chars().count() == 1);
    let letter = |key: &&RawNode| one(&key) && key.label.as_deref().is_some_and(|label| label.chars().all(char::is_alphabetic));
    let other_case = |key: &&RawNode| key.label.as_deref().is_some_and(|label| label != text && (label == text.to_lowercase() || label == text.to_uppercase()));
    let has_letters = typing.iter().any(letter);
    let plane = if typing.iter().any(other_case) {
        named("shift")
    } else if wanted.is_alphabetic() == has_letters {
        // A letter that these letters do not have, or a mark that neither the digits nor the marks behind them have.
        named("shift").filter(|_| !has_letters)
    } else {
        named("more")
    };
    plane.map_or(Press::Missing, |key| Press::Plane(at(key), typing.iter().find(one).map(at)))
}

/// Taps that go out with no look between them.
#[derive(Debug, Default, PartialEq)]
pub struct Run {
    pub taps: Vec<Keycap>,
    /// How many of the taps are out once each character of the text is typed. Shift is a tap of its own.
    ends: Vec<usize>,
    /// Which of the taps are on shift.
    pub shifts: Vec<usize>,
}

impl Run {
    /// How many characters the taps type.
    pub fn typed(&self) -> usize {
        self.ends.len()
    }

    /// How many taps are left once `typed` characters are in.
    pub fn after(&self, typed: usize) -> usize {
        self.taps.len() - typed.checked_sub(1).map_or(0, |last| self.ends[last])
    }

    /// The key that shows whether the keys are still the ones that were read: a letter, which also tells small ones from
    /// capitals. Shift and the space look the same over both.
    pub fn proof(&self) -> &Keycap {
        self.taps.iter().find(|key| key.label.len() == 1 && key.label.as_bytes()[0].is_ascii_alphabetic()).unwrap_or(&self.taps[0])
    }

    fn push(&mut self, shift: Option<Keycap>, key: Keycap) {
        if let Some(shift) = shift {
            self.shifts.push(self.taps.len());
            self.taps.push(shift);
        }
        self.taps.push(key);
        self.ends.push(self.taps.len());
    }
}

/// The key that types a letter from a to z, whichever case the keys show, and shift.
fn cased(screen: &RawSnapshot, wanted: char) -> Option<(Keycap, Option<Keycap>)> {
    let other = if wanted.is_ascii_uppercase() { wanted.to_ascii_lowercase() } else { wanted.to_ascii_uppercase() };
    // A Turkish keyboard has two keys for an i, and neither types the other case of what it shows.
    let dotless = |node: &RawNode| node.on_keyboard && matches!(node.label.as_deref(), Some("\u{131}" | "\u{130}"));
    match (press(screen, wanted), press(screen, other)) {
        (Press::Key(key), Press::Plane(shift, _)) => Some((key, Some(shift))),
        (Press::Key(key), _) => Some((key, None)),
        (Press::Plane(shift, _), Press::Key(key)) if !(matches!(wanted, 'i' | 'I') && screen.nodes.iter().any(dotless)) => Some((key, Some(shift))),
        _ => None,
    }
}

/// The keys for the start of a text that can be tapped with no look between them, `most` at the most: each is on the
/// screen as it was read, and what the keys show at each is known from what the ones before it typed.
///
/// A letter lowers capitals, so a tap on shift goes in front of every capital behind it, unless the keyboard may raise
/// them at any letter. Two of those are at least `apart` taps from each other, since iOS drops a second one that comes
/// sooner. A space raises the capitals of some fields, so it ends the run unless this keyboard is known to never do that.
/// So does any other key that may change the keys, and the first of two spaces, which iOS makes a full stop of.
///
/// Return is never one of several. It hands the text to the app, which needs the time to hear of the last letter first.
pub fn run(screen: &RawSnapshot, text: &str, most: usize, apart: usize, raises: Raises) -> Run {
    let mut run = Run::default();
    let read = capitals(screen);
    let mut up = read;
    let mut rest = text.chars().peekable();
    while let Some(wanted) = rest.next_if(|next| *next != '\n' || run.taps.is_empty()) {
        let (shift, key) = match up.filter(|_| wanted.is_ascii_alphabetic() && raises != Raises::Unknown) {
            Some(up) => match cased(screen, wanted) {
                Some((key, _)) if up == wanted.is_ascii_uppercase() => (None, key),
                Some((key, Some(shift))) => (Some(shift), key),
                _ => break,
            },
            // Only a letter from a to z is known by what its key shows in the other case.
            None if up != read && !matches!(wanted, ' ' | '\u{8}') => break,
            None => match press(screen, wanted) {
                Press::Key(key) => (None, key),
                _ => break,
            },
        };
        let too_soon = shift.is_some() && run.shifts.last().is_some_and(|last| run.taps.len() - last < apart);
        if too_soon || run.taps.len() + usize::from(shift.is_some()) >= most {
            break;
        }
        run.push(shift, key);
        let goes_on = match wanted {
            'A'..='Z' => raises != Raises::Unknown,
            ' ' => up.is_some() && raises == Raises::Never && rest.peek() != Some(&' '),
            // An emptied field raises the capitals, which leaves the delete key as it is.
            '\u{8}' => rest.peek() == Some(&wanted),
            _ => keeps_keys(wanted),
        };
        if !goes_on {
            break;
        }
        if wanted.is_ascii_alphabetic() {
            up = up.map(|_| false);
        }
    }
    run
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{CoordinateUnit, Orientation, Rect, ViewportSize};

    fn key(role: &str, label: &str, identifier: &str, x: f64) -> RawNode {
        let mut node = RawNode::new(0, 3, role);
        node.label = Some(label.into());
        node.identifier = (!identifier.is_empty()).then(|| identifier.into());
        node.rect = Rect { x, y: 600.0, width: 30.0, height: 40.0 };
        node.enabled = true;
        node.on_keyboard = true;
        node
    }

    fn keyboard(keys: &[(&str, &str, &str)]) -> RawSnapshot {
        let nodes = keys.iter().enumerate().map(|(at, (role, label, identifier))| key(role, label, identifier, 40.0 * at as f64)).collect();
        RawSnapshot {
            app_name: None,
            app_bundle_id: None,
            nodes,
            hidden_secure: None,
            viewport: ViewportSize { width: 400.0, height: 800.0 },
            scale: 3.0,
            unit: CoordinateUnit::Pt,
            orientation: Orientation::Portrait,
            keyboard: KeyboardInfo::Visible { frame: Rect { x: 0.0, y: 500.0, width: 400.0, height: 300.0 } },
            gesture_top: None,
            truncated: false,
            warnings: Vec::new(),
            capture_ms: 0.0,
        }
    }

    fn cap(keys: &RawSnapshot, at: usize) -> Keycap {
        let key = &keys.nodes[at];
        Keycap { at: Point { x: 40.0 * at as f64 + 15.0, y: 620.0 }, label: key.label.clone().unwrap(), identifier: key.identifier.clone().unwrap_or_default() }
    }

    fn labels(run: &Run) -> Vec<String> {
        run.taps.iter().map(|key| key.label.clone()).collect()
    }

    fn key_at(keys: &RawSnapshot, at: usize) -> Press {
        Press::Key(cap(keys, at))
    }

    fn plane_at(keys: &RawSnapshot, at: usize) -> Press {
        Press::Plane(cap(keys, at), Some(cap(keys, 0)))
    }

    const LETTERS: [(&str, &str, &str); 7] = [
        ("Key", "q", ""),
        ("Key", "a", ""),
        ("Button", "shift", "shift"),
        ("Key", "delete", "delete"),
        ("Key", "numbers", "more"),
        ("Key", "space", "space"),
        ("Button", "go", "Return"),
    ];

    #[test]
    fn a_character_is_typed_by_the_key_that_shows_it_and_the_keys_that_do_something_else_by_their_identifier() {
        let letters = keyboard(&LETTERS);
        let typed = [('a', key_at(&letters, 1)), (' ', key_at(&letters, 5)), ('\n', key_at(&letters, 6)), ('\u{8}', key_at(&letters, 3))];
        for (wanted, press_) in typed {
            assert_eq!(press(&letters, wanted), press_, "{wanted:?}");
        }
        let pad = keyboard(&[("Key", "1", ""), ("Key", "Shift", ""), ("Key", "0", ""), ("Key", "Delete", "")]);
        assert_eq!(
            [press(&pad, '0'), press(&pad, '\u{8}'), press(&pad, 'a'), press(&pad, '\n')],
            [key_at(&pad, 2), key_at(&pad, 3), Press::Missing, Press::Missing]
        );
    }

    #[test]
    fn a_character_on_other_keys_is_reached_by_the_key_that_shows_them() {
        let letters = keyboard(&LETTERS);
        // A capital is behind shift, a digit or a mark behind the key for more, and an accent behind nothing.
        assert_eq!(
            [press(&letters, 'A'), press(&letters, '7'), press(&letters, '@'), press(&letters, 'ï')],
            [plane_at(&letters, 2), plane_at(&letters, 4), plane_at(&letters, 4), Press::Missing]
        );
        let capitals = keyboard(&[("Key", "Q", ""), ("Key", "A", ""), ("Button", "shift", "shift")]);
        assert_eq!([press(&capitals, 'A'), press(&capitals, 'a')], [key_at(&capitals, 1), plane_at(&capitals, 2)]);
        // The digits have their marks behind shift and the letters behind the key for more.
        let digits = keyboard(&[("Key", "1", ""), ("Key", "@", ""), ("Button", "symbols", "shift"), ("Key", "letters", "more")]);
        assert_eq!([press(&digits, '@'), press(&digits, '#'), press(&digits, 'a')], [key_at(&digits, 1), plane_at(&digits, 2), plane_at(&digits, 3)]);
    }

    #[test]
    fn a_suggestion_that_reads_like_a_key_is_not_tapped_for_it() {
        // The bar above the keys offers words as buttons, and `I` is one of them.
        let keys = keyboard(&[("Button", "I", ""), ("Key", "i", ""), ("Button", "shift", "shift")]);
        assert_eq!([press(&keys, 'i'), press(&keys, 'I')], [key_at(&keys, 1), Press::Plane(cap(&keys, 2), Some(cap(&keys, 1)))]);
    }

    #[test]
    fn a_run_ends_at_the_key_that_changes_the_keys_and_before_one_that_is_not_there() {
        let letters = keyboard(&LETTERS);
        let typed = |screen: &RawSnapshot, text: &str, most: usize| -> Vec<String> { labels(&run(screen, text, most, 5, Raises::Unknown)) };
        // A space can raise the capitals, a capital and a digit are on other keys, and there is a most.
        assert_eq!(typed(&letters, "qa qa", 12), ["q", "a", "space"]);
        assert_eq!([typed(&letters, "qaQ", 12), typed(&letters, "qa7", 12), typed(&letters, "qaqa", 2)], [["q", "a"]; 3]);
        let capitals = keyboard(&[("Key", "Q", ""), ("Key", "A", ""), ("Button", "shift", "shift")]);
        assert_eq!((typed(&capitals, "QA", 12), typed(&capitals, "qa", 12)), (vec!["Q".to_owned()], vec![]));
        let digits = keyboard(&[("Key", "1", ""), ("Key", "2", ""), ("Key", "@", ""), ("Key", "letters", "more")]);
        assert_eq!(typed(&digits, "12@1", 12), ["1", "2", "@"]);
        // Backspaces go together, and the text behind them does not: an emptied field has its capitals up.
        assert_eq!(typed(&letters, "\u{8}\u{8}qa", 12), ["delete", "delete"]);
        // Return goes alone, once the app has heard of the letters.
        assert_eq!((typed(&letters, "qa\n", 12), typed(&letters, "\nqa", 12)), (vec!["q".to_owned(), "a".to_owned()], vec!["go".to_owned()]));
    }

    #[test]
    fn a_run_goes_on_over_a_space_and_taps_shift_for_a_capital_where_the_keyboard_raises_none_by_itself() {
        let letters = keyboard(&LETTERS);
        let typed = |screen: &RawSnapshot, text: &str, raises: Raises| labels(&run(screen, text, 12, 5, raises)).join(" ");
        assert_eq!(typed(&letters, "Qa qA", Raises::Never), "shift q a space q shift a");
        // A space raises the capitals of some fields, and every letter does in others.
        assert_eq!(typed(&letters, "qA qa", Raises::AtStarts), "q shift a space");
        assert_eq!(typed(&letters, "qA qa", Raises::Unknown), "q");
        // iOS makes a full stop of two spaces, which are as far apart as ever.
        assert_eq!(typed(&letters, "q  a", Raises::Never), "q space");
        // The digits are on other keys, and a space there brings the letters back.
        assert_eq!(typed(&letters, "q 7", Raises::Never), "q space");
        assert_eq!(typed(&keyboard(&[("Key", "1", ""), ("Key", "space", "space"), ("Key", "letters", "more")]), "1 1", Raises::Never), "1 space");
        // Capitals that are up type one, and small letters behind it.
        let capitals = keyboard(&[("Key", "Q", ""), ("Key", "A", ""), ("Button", "shift", "shift"), ("Key", "space", "space")]);
        assert_eq!(typed(&capitals, "QaA q", Raises::AtStarts), "Q A shift A space");
        // A second tap on shift comes no sooner than five taps behind the first.
        assert_eq!([typed(&letters, "QA", Raises::Never), typed(&letters, "QaaA", Raises::Never)], ["shift q", "shift q a a"]);
        assert_eq!(typed(&letters, "QaaaA", Raises::Never), "shift q a a a shift a");
        assert_eq!(typed(&capitals, "qa", Raises::AtStarts), "shift Q A");
        assert_eq!(typed(&capitals, "Qa", Raises::Unknown), "Q");
        // The first capital lowers the keys, and nothing read over capitals tells what any but a to z types by then.
        let umlaut = keyboard(&[("Key", "B", ""), ("Key", "\u{c4}", ""), ("Key", "!", ""), ("Key", "1", ""), ("Button", "shift", "shift")]);
        assert_eq!(["B\u{c4}", "B!", "B1"].map(|text| typed(&umlaut, text, Raises::AtStarts)), ["B"; 3]);
        let small = keyboard(&[("Key", "b", ""), ("Key", "\u{e4}", ""), ("Button", "shift", "shift")]);
        assert_eq!(typed(&small, "B\u{e4}", Raises::AtStarts), "shift b \u{e4}");
        // A tap on shift never goes last, where it would leave the capitals up.
        let most = |most: usize| labels(&run(&letters, "qaQ", most, 5, Raises::Never)).join(" ");
        assert_eq!([most(2), most(3), most(4)], ["q a", "q a", "q a shift q"]);
        assert_eq!(run(&letters, "Q", 1, 5, Raises::Never), Run::default());
        // The capital of a Turkish i is no I.
        let turkish = keyboard(&[("Key", "i", ""), ("Key", "\u{131}", ""), ("Key", "a", ""), ("Button", "shift", "shift")]);
        assert_eq!([typed(&turkish, "aiA", Raises::Never), typed(&turkish, "aI", Raises::Never)], ["a i shift a", "a"]);
    }

    #[test]
    fn a_run_is_proved_by_a_letter_and_counts_what_is_left_of_it_in_taps() {
        let letters = keyboard(&LETTERS);
        let typed = run(&letters, " Qa", 12, 5, Raises::Never);
        // Shift and the space read the same over capitals, which a letter does not.
        assert_eq!((labels(&typed).join(" "), typed.proof().label.as_str(), typed.typed()), ("space shift q a".to_owned(), "q", 3));
        assert_eq!([0, 1, 2, 3].map(|arrived| typed.after(arrived)), [4, 3, 1, 0]);
        assert_eq!(run(&letters, "\u{8}\u{8}", 12, 5, Raises::Unknown).proof().label, "delete");
    }

    #[test]
    fn what_a_keyboard_raises_its_capitals_for_shows_in_an_empty_field_and_behind_a_letter() {
        let (small, capitals) = (keyboard(&LETTERS), keyboard(&[("Key", "Q", ""), ("Button", "shift", "shift")]));
        let digits = keyboard(&[("Key", "1", ""), ("Key", "letters", "more")]);
        let new = Raises::default();
        assert_eq!([&small, &capitals, &digits].map(|screen| new.learn(screen, true, None)), [Raises::Never, Raises::Unknown, Raises::Unknown]);
        // Text that is there already may have the caret inside a word, and behind a full stop nothing starts yet.
        assert_eq!([new.learn(&small, false, None), new.learn(&small, false, Some('.')), new.learn(&small, false, Some(' '))], [Raises::Unknown; 3]);
        assert_eq!([new.learn(&small, false, Some('G')), new.learn(&capitals, false, Some('G'))], [Raises::AtStarts, Raises::Unknown]);
        assert_eq!(Raises::Never.learn(&small, false, Some('a')), Raises::Never);
        // The keyboard may be slow to lower a capital. Any other that is up says that the field raises them after all.
        assert_eq!(['A', 'a', ' '].map(|last| Raises::Never.learn(&capitals, false, Some(last))), [Raises::Never, Raises::Unknown, Raises::Unknown]);
        assert_eq!(Raises::Never.learn(&capitals, true, None), Raises::Unknown);
        assert_eq!(['a', ' '].map(|last| Raises::AtStarts.learn(&capitals, false, Some(last))), [Raises::Unknown, Raises::AtStarts]);
    }

    #[test]
    fn a_text_costs_a_tap_for_each_key_and_one_more_where_the_keys_change() {
        let taps = |text: &str| taps(text, "").unwrap();
        assert_eq!(taps("abc"), 3);
        // Shift and the letter.
        assert_eq!(taps("Ab"), 3);
        // The key for the digits once, and a space that brings the letters back.
        assert_eq!(taps("a12 b"), 6);
        // A mark beside the digits, one behind them, and the way back to a digit.
        assert_eq!([taps("@"), taps("#"), taps("#7")], [2, 3, 5]);
        // What the test iPhone took 40 taps for.
        assert_eq!(taps("Hello World, 42 Main St. #7 ok"), 40);
        // A letter that the keys in view have is one of them, with its capital behind shift.
        assert_eq!([super::taps("aé", ""), super::taps("aé", "é"), super::taps("É", "é"), super::taps("a€", "é")], [None, Some(2), Some(2), None]);
    }

    #[test]
    fn the_keys_of_the_screen_suit_a_short_text_that_ios_will_not_correct() {
        // A word above the keys, as iOS offers them where it corrects, and the same bar with nothing on its buttons.
        let offer = |word: &str| {
            let mut offer = key("Button", word, "", 0.0);
            offer.rect.y = 520.0;
            offer
        };
        let (mut corrects, mut silent) = (keyboard(&LETTERS), keyboard(&LETTERS));
        corrects.nodes.push(offer("The"));
        silent.nodes.push(offer(""));
        let plain = keyboard(&LETTERS);
        assert_eq!(
            [suit(&corrects, "ab", "", 20), suit(&corrects, "12 34", "", 20), suit(&silent, "ab", "", 20), suit(&plain, "ab", "", 20)],
            [false, true, true, true]
        );
        // Behind a digit iOS has no word to offer in a field that it corrects either, so the buttons tell nothing there.
        assert_eq!(
            [suit(&silent, "ab", "old", 20), suit(&silent, "ab", "12", 20), suit(&silent, "34", "12", 20), suit(&plain, "ab", "12", 20)],
            [true, false, true, true]
        );
        // As many keys as there is time for, and no character without a key.
        assert_eq!(
            [suit(&plain, "abab", "", 4), suit(&plain, "ababa", "", 4), suit(&plain, "Abab", "", 4), suit(&plain, "a\u{e9}", "", 4)],
            [true, false, false, false]
        );
        let mut gone = keyboard(&LETTERS);
        gone.keyboard = KeyboardInfo::Absent;
        assert!(!suit(&gone, "ab", "", 20));
    }

    #[test]
    fn a_keyboard_that_is_not_up_or_a_key_that_is_off_has_no_tap() {
        let mut gone = keyboard(&LETTERS);
        gone.keyboard = KeyboardInfo::Absent;
        assert_eq!(press(&gone, 'a'), Press::Missing);
        let mut off = keyboard(&LETTERS);
        off.nodes[6].enabled = false;
        assert_eq!(press(&off, '\n'), Press::Missing);
    }
}
