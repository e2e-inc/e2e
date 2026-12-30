---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` dropping a link, dialog, or other named element whose own box is empty while its children paint, such as a link around a floated image or a dialog around a fixed panel. `toBeVisible()` still treats such an element as hidden.
