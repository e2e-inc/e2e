---
'@e2e-dev/mobile-experimental': patch
---

Fix taps and swipes on Android starting the Home or Recents gesture when a node reaches the bottom edge of a screen with gesture navigation, which could leave a busy emulator stuck with no app in front.

A tap now lands on the part of the node above the gesture strip, and a swipe starts above it. A node that lies wholly in the strip is scrolled out of it first, and refused when nothing scrolls it. `screen.swipe({ from, to })` fails with `ACTION_FAILED` when `from` is in the strip, while `screen.tapAt()` still taps there. Needs Android 12 or later.
