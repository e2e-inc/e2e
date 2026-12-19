---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.screenshot()` on Chromium and Electron ending the page's CSS animations, which ran the app's `animationend` handlers. A screenshot now holds animations still while it is taken, and they go on from where they would be afterwards.
