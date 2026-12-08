---
'@e2e-dev/bidi': patch
---

`bidi({ connect })` refuses a `browser` that is neither `'chromium'` nor `'firefox'`, such as a typo or `null`, as it does without `connect`, instead of taking it as Chromium.
