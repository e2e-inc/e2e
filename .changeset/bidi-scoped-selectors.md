---
'@e2e-dev/bidi': patch
---

A selector given `within` runs from each element the `within` locator matches, as on `@e2e-dev/web`: XPath starts there (`xpath=..` is its parent), and a CSS selector's descendant parts stay inside it, so `browser.locator('section p', { within: div })` no longer matches through a `section` outside the `div`. A `:scope` with a sibling combinator, such as `:scope + p`, still reaches past it, as in Playwright.
