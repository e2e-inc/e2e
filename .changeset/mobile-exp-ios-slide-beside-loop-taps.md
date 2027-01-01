---
'@e2e-dev/mobile-experimental': patch
---

Fix `tap()` passing without pressing a control that slides or fades in while something else on the screen loops, on iOS simulators.

An action on a control that the engine just saw move or appear beside a looping animation now waits for up to a second.
