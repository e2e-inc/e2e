---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `pressSequentially()` and `focus()` leaving the caret at the start of a prefilled `email` or `number` input, of the field behind a `<label>` locator, and of a contenteditable editor that ends in a non-editable block. The typed text is now appended in these fields too. A `<label>` locator now also focuses a form-associated custom element that overrides `focus()`.
