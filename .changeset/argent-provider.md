---
'@e2e-dev/argent': patch
---

Add `@e2e-dev/argent`: `argent()` runs iOS targets on Argent Cloud hosted simulators, one cloud machine and simulator per worker slot, and installs the target's build. Set `ARGENT_CLOUD_API_KEY` in the run environment. On first use the provider downloads the `sim-remote` 1.3.1 it pins from GitHub, checks its sha256, and caches it; `SIM_REMOTE_BIN` names another build, and `PATH` is not searched. The client runs on Apple silicon Macs or Linux (x86_64 or arm64) and needs no Xcode. Needs `@e2e-dev/mobile` 0.13.2 or later.
