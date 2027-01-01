---
'@e2e-dev/mobile-experimental': patch
---

Fix a brief USB disconnect of an Android phone failing the rest of the test and losing its video. A call now waits up to 5 seconds, within its own timeout, for the phone to come back. Input that may have reached the phone before the disconnect is never sent twice. A video that was recording when the phone disconnected ends there.
