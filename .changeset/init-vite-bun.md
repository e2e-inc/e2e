---
'e2e': patch
---

Fix `e2e init` not recognizing a Vite dev script that runs through Bun, such as `bunx --bun vite`. A `vite` script that Bun or Yarn would run in place of the Vite binary is now reported as unsupported.
