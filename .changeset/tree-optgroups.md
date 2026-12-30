---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` leaving out `<optgroup>` labels, so same-named options of different groups looked identical. A select now lists each group as a `group` named by its label, over its own options.
