---
'@e2e-dev/bidi': patch
---

A `bidi()` attempt lets go of a body a route fulfilled once its request completes or fails, instead of keeping every fulfilled body until the attempt ends. A response a wait returned still reads its body.
