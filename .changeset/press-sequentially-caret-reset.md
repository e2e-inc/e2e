---
'@e2e-dev/web': patch
'@e2e-dev/core': patch
'e2e': patch
---

Fix `pressSequentially()` on the web typing at the caret or selection an `<input>` kept from an earlier focus. As in Playwright, an input that did not hold focus now gets its caret moved to the start first, so the text goes before its value and a leftover selection is not replaced.

For engine authors: the `focus` action now carries `resetSelection: true` when `pressSequentially()` sends it.
