---
'@e2e-dev/core': patch
'e2e': patch
---

Add a warning when `dispose()` cannot remove the temporary artifacts directory for a standalone `launch()`. The warning names the directory and goes to `onEvent` or, without a listener, to `process.emitWarning()`.
