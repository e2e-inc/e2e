---
'@e2e-dev/argent': patch
---

Add `@e2e-dev/argent`: `argent()` runs iOS targets on Argent Cloud hosted simulators, one cloud machine and simulator per worker slot, and installs the target's build. Set `ARGENT_CLOUD_API_KEY` in the run environment and put `sim-remote` 1.0.1 or newer on `PATH`. The client runs on Apple silicon Macs or Linux (x86_64 or arm64) and needs no Xcode. Needs `@e2e-dev/mobile` 0.13.1 or later.
