---
'@e2e-dev/mobile-experimental': patch
---

Fix what a run leaves behind on a physical Android device. `context.setAirplaneMode()` puts back whether Wi-Fi stays on in airplane mode, `context.setLocation()` no longer risks leaving a mocked location on the phone when its cleanup has to be retried, and `app.close()` leaves the work profile's copy of the app running. `context.setOrientation()` is also faster.
