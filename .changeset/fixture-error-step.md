---
'@e2e-dev/core': patch
---

An engine fixture method's error no longer ends in ` in <method>` when the engine's message opens with the step it failed in (`close window: ...`); any other message, a timeout, and a stale read still name the call.
