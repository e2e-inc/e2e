---
'@e2e-dev/bidi': patch
---

Omit default `null`, `false`, `'none'`, and empty `attributes` fields from `pageRead` JSON responses and restore them on the host, cutting read wire payloads by roughly 60%.
