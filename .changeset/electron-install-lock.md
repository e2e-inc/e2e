---
'@e2e-dev/electron': patch
---

Download the Electron binary one process at a time. Runs that started together, or projects that link to one `electron` package (a pnpm workspace, a scratch project that takes its dependencies from a checkout), each extracted the binary over the other, and a test could start a half-written `Electron Framework`, which macOS refuses to load. The process that writes the binary now holds a lock in the package's directory, and the other runs wait for it.
