---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` steps that end by dismissing a dialog, which could not be recorded and never finished replaying. When the last action of a step closes the element a `hidden` replay check names, such as tapping `Not Now`, the step now records with that check beside a result that was already on screen and replays with no model call.
