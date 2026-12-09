---
"@e2e-dev/mobile": patch
---

A `locator.swipe()` on a node that reaches under the soft keyboard now runs inside the part of the node above the keyboard, as `scrollTo` already does, instead of failing where agent-device cuts its swipe viewport at the keyboard's top edge. When the keyboard covers the whole node, or is up with unknown bounds, the swipe fails as `NOT_ACTIONABLE` before anything is sent.
