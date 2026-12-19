---
'@e2e-dev/web': patch
---

Fix locators, `getByLabel()`, `frameLocator()`, and `screen.tree()` on Chromium for pages that load Prototype.js.

On such pages, a locator could act on the wrong element or fail with `INVALID_LOCATOR`, `getByLabel()` could miss a field labelled with `aria-labelledby`, and `screen.tree()` or `frameLocator()` could fail with `ENGINE_FAILURE` or leave out a frame's content.
