---
'@e2e-dev/e2b': patch
'@e2e-dev/limrun': patch
'@e2e-dev/revyl': patch
'@e2e-dev/testmu': patch
'@e2e-dev/browserstack': patch
---

Require `@e2e-dev/mobile` 0.14.0 or newer so the providers and the engine use the same version of agent-device.

agent-device 0.22 no longer bundles the BrowserStack and Limrun providers. `@e2e-dev/browserstack` now depends on `@agent-device/browserstack` and `@e2e-dev/limrun` on `@agent-device/limrun`, at the engine's version, and each lease's daemon loads the plugin from a home of its own.
