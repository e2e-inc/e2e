---
'@e2e-dev/bidi': patch
---

`filter({ hasText })` and `filter({ hasNotText })` test each match's whole text, as on `@e2e-dev/web`. A match passed when any descendant's text matched, so `locator('div').filter({ hasText: /^hello$/ })` also kept a `div` holding `<span>hello</span>world`, and the reader's line breaks between blocks stopped a regular expression from matching text Playwright reads as one run.
