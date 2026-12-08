---
'@e2e-dev/bidi': patch
---

On a page of more than 50,000 elements, a `browser.locator` whose selector matches nothing reads as absent, so `toBeHidden()`, `toHaveCount(0)`, and `count()` answer at once. Such a locator read again until its timeout, since the engine reads at most 50,000 elements and could not tell an element it did not read from one that is not there; the page now counts each selector's matches in the whole document.
