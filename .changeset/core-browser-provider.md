---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Move the `BrowserProvider` seam (`BrowserProvider`, `BrowserLease`, `BrowserRequest`, `CdpTarget`, `BrowserWorkerData`, `prepareLeases`, `WorkerLeases`, `asBrowserProvider`, `releaseEach`, and their supporting types) from `@e2e-dev/web` to `@e2e-dev/core/engine` so other browser engines that attach over CDP can adopt the same hosted browser provider contract. Only `@e2e-dev/web` accepts hosted providers in this change (`@e2e-dev/bidi` support follows separately), and `@e2e-dev/web` continues to re-export the public types and `releaseEach`.
