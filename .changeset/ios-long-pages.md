---
'@e2e-dev/mobile-experimental': patch
---

Fix `toBeHidden()` passing for visible controls after the first 1,000 children on iOS simulators. The simulator now reads up to 4,096 children per element and reports an incomplete tree if an element exceeds that limit.
