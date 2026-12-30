---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` showing the characters of field values and button input captions that `-webkit-text-security` masks on screen. They read as mask characters there, also inside a row or cell name. `getByRole(..., { name })`, `inputValue()`, and `toHaveValue` still read the real value, and a replayed `value` check no longer passes on a masked field.
