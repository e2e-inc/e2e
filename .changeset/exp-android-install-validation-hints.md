---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.install()` on Android emulators and devices to reject App Bundles, non-APK archives, and corrupt files with `INVALID_ARGUMENT` before uninstalling on `reinstall: true`.

Also add actionable hints for common Android install failures including ABI mismatch, missing splits, unsupported SDK version, insufficient storage, missing signing certificates, and damaged APKs.
