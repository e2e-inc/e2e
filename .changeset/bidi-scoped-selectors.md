---
'@e2e-dev/bidi': patch
---

A selector given `within` runs from each element the `within` locator matches, as on `@e2e-dev/web`: XPath starts there (`xpath=..` is its parent), and every element a CSS selector names must be inside it, so `browser.locator('section p', { within: div })` no longer matches through a `section` outside the `div`.
