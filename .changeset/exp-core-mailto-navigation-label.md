---
'@e2e-dev/core': patch
---

Preserve `mailto:` labels in `navigationLabel()` (while still stripping queries and suppressing `user:pass@host` credentials) so failed `screen.navigate('mailto:...')` calls report the underlying engine error instead of bare `"navigation failed"`.
