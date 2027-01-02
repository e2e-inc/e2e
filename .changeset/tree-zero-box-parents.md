---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` dropping a link, dialog, or other named element whose own box is empty while its children paint, such as a link around a floated image or a dialog around a fixed panel. A tap on such an element now clicks the content it paints, where it used to fail with "it has no box on screen". `toBeVisible()` still treats such an element as hidden.
