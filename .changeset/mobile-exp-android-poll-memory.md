---
'@e2e-dev/mobile-experimental': patch
---

Fix memory growing in long Android sessions that poll locators, for example with `expect(locator).toBeVisible()`. Each located node kept the position of every view on its screen in memory, for up to 2,048 nodes.
