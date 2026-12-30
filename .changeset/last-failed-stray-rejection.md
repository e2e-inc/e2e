---
"e2e": patch
---

Fix `e2e run --last-failed` ignoring an `UNHANDLED_REJECTION` that no test carries, so the rerun could pass or stop with `NO_TESTS`. It now runs every test the previous run selected.
