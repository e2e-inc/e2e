---
'@e2e-dev/mobile-experimental': patch
---

Clamp horizontal `locator.swipe()` start points outside Android's left and right System Back edge-gesture zones when gesture navigation is enabled, preventing edge-clipped carousel swipes from accidentally triggering Back.
