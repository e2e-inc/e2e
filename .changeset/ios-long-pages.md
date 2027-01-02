---
'@e2e-dev/core': patch
'@e2e-dev/mobile-experimental': patch
---

Fix `toBeHidden()` and `toHaveCount(0)` passing for visible controls on long iOS simulator pages. The engine now reads up to 4,096 children per element and keeps waiting for controls to appear, but reports `ENGINE_FAILURE` if skipped children prevent it from confirming absence.
