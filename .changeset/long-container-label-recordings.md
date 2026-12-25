---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` recordings that were marked `truncated` and never replayed when a control sat in a row, group, or dialog whose label is over 300 characters. These steps now replay, and `--strict-cache` no longer fails them with `REPLAY_MISSING`.

Action summaries also name a row by its title, as in `tap button "Remove" in "Grace Hopper"`, instead of printing the raw list of row labels.
