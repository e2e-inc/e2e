---
"e2e": patch
---

Fix e2e calls in `afterEach`, `afterAll`, and fixture teardown failing with `CANCELLED` once Ctrl-C, `--max-failures`, or `--max-duration` stops a run. They now share one `cleanupTimeout`, and a second Ctrl-C still cancels them.
