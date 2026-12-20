---
e2e: patch
'@e2e-dev/core': patch
---

Add `e2e run --no-model` for CI. Replay recorded actions with locator checks and fail before a live model or executor runs. Catching a refused step still fails the test. The report counts model calls across attempts and marks incomplete cost estimates. Custom test filters can report calls with `TestFilterContext.startModelCall`.
