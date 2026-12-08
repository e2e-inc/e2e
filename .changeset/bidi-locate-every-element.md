---
'@e2e-dev/bidi': patch
---

A locator now reads every element of the page, not the first 50,000: on a larger page it finds an element past them, and a `screen` query that matches nothing reads as absent at once instead of waiting out its timeout. An observation still lists at most 3,000 nodes.
