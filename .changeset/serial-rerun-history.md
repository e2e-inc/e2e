---
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Fix `--last-failed` splitting a serial group's attempts in `report-with-reruns.json` when you add or remove a group with the same name on another target. A serial test that was outside its group during a rerun no longer shows another test's failure from that rerun.
