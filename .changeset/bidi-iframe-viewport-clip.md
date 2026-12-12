---
'@e2e-dev/bidi': patch
---

Fix pointer actions inside iframes on `bidi()` targets to clip element boxes against the iframe's own viewport instead of skipping clipping, so tall or partially scrolled elements inside an iframe click their visible area.
