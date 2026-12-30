---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
'@e2e-dev/mobile-experimental': patch
---

Add `reads: true` to the options of an engine's `step`, for a member that changes nothing, such as a listing or a wait for a download.

Agent code can call such a member while it may only look, and the call takes no action slot. Members that don't set it count as actions there.
