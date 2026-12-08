---
'@e2e-dev/bidi': patch
---

`browser.locator(selector, { within })` on a `bidi()` target runs inside the frame of its `within` locator: `locator('p', { within: frameLocator('#f').locator('section') })` finds the `p` in that frame's `section`. It found nothing, since the read did not enter frames for it.
