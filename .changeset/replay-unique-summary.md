---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a replayed `unique()` step reporting the value of the run that recorded it, which could send a later `agent.act` to the old record.

The replayed step's `summary` no longer repeats the agent's sentence from the recording run, and new recordings of such steps do not store it.
