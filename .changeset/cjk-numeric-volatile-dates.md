---
'e2e': patch
'@e2e-dev/core': patch
---

Fix replay so changes to Chinese, Japanese and Korean dates and times or numeric dates with four-digit years no longer invalidate a step that also shows a stable change. If an older recording used one of these values as a regular anchor, re-record it before running with `--strict-cache`.
