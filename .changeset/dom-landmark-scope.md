---
'@e2e-dev/dom': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Fix the landmark role of a header or footer inside a container with multiple role tokens or a native sectioning role override. The first recognized role determines the scope.
