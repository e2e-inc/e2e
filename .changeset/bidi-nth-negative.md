---
'@e2e-dev/bidi': patch
---

`nth=` with a negative index counts from the end on a `bidi()` target, as on `@e2e-dev/web`: `p >> nth=-2` is the second-to-last `p`. Only `nth=-1` matched; any other negative index matched nothing.
