---
'e2e': patch
'@e2e-dev/core': patch
---

Fix replay so changes to Chinese, Japanese and Korean dates and times or numeric dates with four-digit years no longer invalidate a step that also shows a stable change. A recorded alert with one of these values now matches the same alert with a different value, with no re-recording. Any other recorded anchor with one of these values still has to match exactly, so re-record those steps before running with `--strict-cache`.
