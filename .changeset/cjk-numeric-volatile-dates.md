---
'e2e': patch
'@e2e-dev/core': patch
---

Fix replay so changes to Chinese, Japanese and Korean dates and times or numeric dates with four-digit years no longer invalidate a step that also shows a stable change.

A recorded alert with one of these values now matches the same alert with a different value, with no re-recording. Before running with `--strict-cache`, re-record steps where any other recorded anchor has one of these values, which still has to match exactly, and steps recorded while one such alert replaced the same alert with another date (`Due 15.11.2026` to `Due 16.11.2026`), which now read as one unchanged alert.

A count worded next to a date or time, like `3 records imported on 15.11.2026`, stays part of the recording: replay requires the same count and accepts another date.
