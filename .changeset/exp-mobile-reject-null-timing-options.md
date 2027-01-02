---
'@e2e-dev/mobile-experimental': patch
---

Reject `settle: null` and `transition: null` in `mobile()` config validation with `INVALID_CONFIG` instead of silently falling back to defaults.
