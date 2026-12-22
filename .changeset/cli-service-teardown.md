---
'e2e': patch
---

Fix `e2e run` and `e2e explore` leaving `server()` processes running after a service throws an uncaught error or the terminal closes.

An uncaught error in a service now stops `e2e run` with `UNCAUGHT_ERROR` and exit code 3, and `SIGHUP` shuts down like Ctrl-C, including in `e2e mcp`.
