---
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Fix `--last-failed` dropping serial test attempts in `report-with-reruns.json` when a same-named group on another target appears or disappears, `serial: true` moves between nested `describe` blocks, or a rerun stops early. Each test now shows its own errors, and the CLI and HTML reporter agree on interrupted retries in older reports.
