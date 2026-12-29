---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix the `text=` of `screen.tree()` lines showing the characters that `-webkit-text-security` masks on screen. It now reads the mask characters, as `textContent()` and `toHaveText` do.
