---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

Agent steps on `file:` apps use the semantic tree even with `vision: true`.
The built-in judge refuses `vision: 'only'` with `POLICY_DENIED`. The runner
skips automatic assertion and failure screenshots and withholds the tree of
files opened outside the app directory. Explicit screenshots and video can
still capture the screen.
