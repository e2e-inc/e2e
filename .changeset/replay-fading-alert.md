---
'@e2e-dev/core': patch
---

Replay a step whose last action answers an alert, such as a permission prompt, when the alert is still fading out. The replay now waits for the alert to go, and still fails if it stays.
