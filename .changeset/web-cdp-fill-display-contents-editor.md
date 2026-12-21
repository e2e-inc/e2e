---
'@e2e-dev/web': patch
---

Fix `locator.fill()` on Chromium failing with "did not keep keyboard focus" on a `contenteditable` editor with `display: contents`, which cannot take focus itself. It now selects the editor's contents and types into them, as Playwright does.
