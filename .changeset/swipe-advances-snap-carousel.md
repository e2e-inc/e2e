---
'@e2e-dev/web': patch
---

Fix `swipe()`, `screen.swipe()`, and the agent's scroll tool not moving a scroll-snap carousel or feed on Chromium when its slides are as large as the container, with or without a small gap between them. The swipe reported success while Chromium snapped back to the slide it started on.
