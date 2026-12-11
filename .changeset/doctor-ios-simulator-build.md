---
"@e2e-dev/mobile": patch
---

Add an `e2e doctor` check verifying that an iOS `app.appPath` bundle is a simulator build matching `app.bundleId`.

Accepts iOS, tvOS, and visionOS simulator builds and names the required simulator SDK when a device build is passed.
