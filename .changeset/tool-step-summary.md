---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `REPLAY_MISSING` under `--strict-cache` giving advice about typed values for a recording that stops at a tool. It now names the tool and points to [what a replayable tool needs](https://e2e.com/docs/tools#cached-runs), or says to pass the value in the instruction or `params` when a read-only tool's input came from the screen.

A replayed step that calls a read-only tool now says its recording keeps no summary and names the tool, so later `agent.act` steps no longer read `step passed` as what it found.
