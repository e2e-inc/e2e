---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.setBiometrics('faceid', ...)` on iOS simulators dropping verdicts posted before the Face ID prompt finishes arming, and refuse `setBiometrics()` and `enrollBiometrics()` with `UNSUPPORTED_CAPABILITY` on simulators that lack the requested sensor.
