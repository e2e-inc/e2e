---
'e2e': patch
---

Retire idle worker processes once their target has no queued tests remaining, freeing workers and engines during long test tails instead of holding them until the run finishes.
