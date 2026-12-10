---
'e2e': patch
'@e2e-dev/core': patch
---

`e2e explore` reads the app log while it explores. The agent gets a read-only `read_app_log` tool that lists the console errors and warnings, uncaught exceptions, failed requests, and error responses since its last read, as far as the engine records them (the web engine records all four; the mobile and desktop engines record no app log), so a failure the screen hides, such as a save that shows "Saved" while its request got a 500, becomes a finding. A read-only project tool reads the attempt's whole app log, `info` lines included, through `getToolContext(options).appLog()`; the name `read_app_log` is reserved. [Exploration](https://e2e.com/docs/explore#errors-the-screen-hides)
