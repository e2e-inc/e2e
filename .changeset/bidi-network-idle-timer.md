---
'@e2e-dev/bidi': patch
---

Waiting for the network to go idle now starts its 500ms quiet when the last request ends, like Playwright, rather than reading a clock on each poll. A page timer of the same length started before that request ended now always fires first.
