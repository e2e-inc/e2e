---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `e2e mcp` failing to restart a shared `app.command` after it exits (including exit code `0`), which left new sessions on an empty page.

The next session now restarts the command cleanly (cleaning up its process group on macOS/Linux) and logs a warning with recent output when `log` is enabled.
