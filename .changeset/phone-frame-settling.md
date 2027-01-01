---
'@e2e-dev/mobile-experimental': patch
---

Speed up actions and `scrollTo()` on physical iPhones, iPads, and Android phones. After a screen change, they now go ahead once the screen stops moving, as on simulators and emulators, instead of waiting out `transition`.
