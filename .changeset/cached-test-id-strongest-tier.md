---
'@e2e-dev/core': patch
---

A cached tap, hover, or drag that waits for a control no longer acts on a same-named control without the recorded test ID once a look has shown that test ID, even when an earlier look matched the control by name only. Several such controls are refused like one: replay keeps looking for the test ID and hands off when the wait runs out, so a replay that stopped at once on them now stops up to 15 seconds later with the same `target-ambiguous` reason, or acts on the recorded control if its test ID comes back.
