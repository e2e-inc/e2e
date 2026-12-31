---
'e2e': patch
---

Fix `e2e run --watch` rerunning without end when a reporter writes its file outside the output directory, such as `ctrf({ outputFile: 'ctrf-report.json' })`. A file that a reporter's `reportFiles` writes no longer counts as a change, from the first run on.
