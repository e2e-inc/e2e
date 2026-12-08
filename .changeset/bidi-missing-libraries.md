---
'@e2e-dev/bidi': patch
---

On Linux, `e2e doctor` fails its `browser` check, and a browser that fails to launch says why, when the browser can't resolve a system library: both name the missing libraries and `e2e-bidi install <browser> --with-deps`.
