---
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Fix serial group members reporting their group's verdict instead of their own status in the terminal, trace pages, and reports. A member keeps `passed` when it never failed, and `flaky` when it failed or timed out before passing, even when its group's status differs.
