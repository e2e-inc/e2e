---
'@e2e-dev/bidi': patch
---

`bidi({ screencast: { size?, quality? } })` sets the video's frame size and each frame's JPEG quality, as `web({ screencast })` does, on Chromium's DevTools screencast and Firefox's screenshot frames alike. `size` defaults to the viewport (the window under `viewport: null`) and `quality` to 90; a provider that records its browsers ignores both.
