---
'@e2e-dev/mobile-experimental': patch
---

Fix a tap or drag on an iOS simulator leaving a finger down on the screen when the simulator did not take the lift in time. The lift is now sent once more.
