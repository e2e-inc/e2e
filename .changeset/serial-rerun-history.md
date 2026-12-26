---
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Fix `--last-failed` dropping serial test attempts in `report-with-reruns.json` when the group changes or a rerun stops early. Each test now shows its own errors, and the CLI and HTML reporter agree on interrupted retries in older reports.
