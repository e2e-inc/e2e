---
'e2e': patch
---

Skip loading the `ai` SDK when opening a live session or invoking session tools whose schemas implement Standard Schema, loading `ai` only for non-standard tool schemas or model calls.
