---
'@e2e-dev/mobile-experimental': patch
---

Improve Android emulator boot reliability, diagnostics, and automatic selection.

- Retry transient ADB disconnects while waiting for an emulator to boot instead of terminating it.
- Keep emulator boot logs on crash or timeout and include their tail lines and acceleration or disk-space hints in the error.
- Read the Android version from stopped AVDs so automatic selection picks the newest API level first, and support `path.rel` AVD paths.
- Treat `CI=false` and `CI=0` as non-headless when booting emulators.
