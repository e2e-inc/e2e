---
'@e2e-dev/mobile-experimental': patch
---

Normalize localized Android `roleDescription` strings (Compose, React Native, and Material) back to their English role names on-device via the target app's own string resources, fixing `getByRole('tab')`, `getByRole('switch')`, `getByRole('tablist')`, and `getByRole('radiogroup')` on non-English devices.
