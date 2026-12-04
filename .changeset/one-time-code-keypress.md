---
'@e2e-dev/core': patch
---

A single character or `Space` sent with `press` or `pressKey` in an agent step is judged as typed text when the step is recorded, so a one-time code sent one key per box is a run-time gap instead of a recording that presses the last run's digits. A recording from an earlier release that presses keys into a one-time-code field, or at the focus once one was shown, hands the step to the agent at the first such key.
