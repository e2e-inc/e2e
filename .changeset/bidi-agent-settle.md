---
'@e2e-dev/bidi': patch
---

After an agent action that starts a navigation, the engine waits for the new page's DOM to be parsed (up to `settle` plus 5 seconds after the action) before the agent observes again, not only the fixed `settle` pause. `settle` is now how long the engine waits for such a navigation to start.
