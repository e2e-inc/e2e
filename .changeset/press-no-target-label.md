---
'@e2e-dev/core': patch
---

An agent's `press` with no target that fails now reads `press <key> failed: ...`, not `press <key> on the focused field failed: ...`: a key with no target goes to whatever has focus, which may be no field, or no window at all.
