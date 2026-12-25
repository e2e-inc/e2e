---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `REPLAY_MISSING` under `--strict-cache` giving advice about typed values for a recording that stops at a project tool. It now names the tool and says to mark it `mutates: false` if it only reads.

A replayed step that calls a read-only tool now says its recording keeps no summary and names the tool, so later `agent.act` steps no longer read `step passed` as what it found.
