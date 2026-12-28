---
"@e2e-dev/mobile": patch
---

On a local iOS simulator, `context.storage.clear()` now also empties the app's App Groups. An app that kept its login there stayed signed in. Other apps that share a group lose that data too.
