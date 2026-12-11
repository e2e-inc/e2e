---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Move the `BrowserProvider` seam (`BrowserProvider`, `BrowserLease`, `BrowserRequest`, `CdpTarget`, `BrowserWorkerData`, `prepareLeases`, `WorkerLeases`, `asBrowserProvider`, `releaseEach`, and their supporting types) from `@e2e-dev/web` to `@e2e-dev/core/engine` so every browser engine that attaches over CDP can accept the same hosted browser providers. `@e2e-dev/web` continues to re-export the public types and `releaseEach`.
