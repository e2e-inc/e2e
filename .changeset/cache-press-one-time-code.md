---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the replay cache pressing the last run's one-time code when the agent entered it one key per box with `press` or `pressKey`.

A single printable key is now recorded like typed text, and older recordings stop at the first such key in a one-time-code field so the agent enters the new code.
