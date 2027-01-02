---
'@e2e-dev/mobile-experimental': patch
---

Fix taps, swipes, and drags failing on Android after a run was killed in the middle of a `longPress`, `swipe`, or `dragTo`, and end such a gesture right away when its step times out or is cancelled, without clicking or dropping.
