---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.navigate()` on iOS simulators flattening non-delivered `INVALID_ARGUMENT` link failures into a generic `ENGINE_FAILURE`, and classify LaunchServices unclaimed-scheme errors independently of macOS language.
