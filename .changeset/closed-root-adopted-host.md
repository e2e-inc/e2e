---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix locators, `screen.tree()`, and `not.toBeVisible()` missing a control in a closed shadow root when a script moved its host between the page and a same-origin iframe after it attached the root.
