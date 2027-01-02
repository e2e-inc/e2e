---
'@e2e-dev/mobile-experimental': patch
---

Fix `scrollIntoView()` on iOS leaving a day of an inline calendar under a bar pinned over the form. It now scrolls the form when the calendar itself has nothing more to show.
