---
'@e2e-dev/mobile-experimental': patch
---

Settle Android's night-mode redraw/crossfade before returning from `context.setAppearance()` (skipping the settle when the requested mode is already active) so immediate screenshots and reads do not capture stale or mid-crossfade frames.
