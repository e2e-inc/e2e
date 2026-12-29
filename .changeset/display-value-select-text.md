---
'@e2e-dev/core': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByDisplayValue()` on the web matching a `<select>` by the `value` attribute of its selected option, which the page does not show. It now matches the text of the selected option, as shown on screen.
