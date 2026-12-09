---
'@e2e-dev/bidi': patch
---

A route added while an attempt was ending no longer turns off routing in the next attempt. The ending attempt could add an intercept after it ended, the next attempt's first route took it, and the ending attempt then removed it, so the next attempt's routes never ran.
