---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` steps that end by dismissing a dialog, such as tapping `Not Now`, which could not be recorded and never finished replaying. They now record with a `hidden` replay check on what the last action closed, beside a result that was already on screen, and `ctx.recordChecks` takes that check by node id as `{ node, check: 'hidden' }`.
