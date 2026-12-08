---
'@e2e-dev/bidi': patch
---

`filter({ has })` and `filter({ hasNot })` search the inner locator from each match, as `@e2e-dev/web` does. Before, a selector's ancestors and a chained locator's first part could match outside the match, so `browser.locator('li').filter({ has: browser.locator('section b') })` also kept an item that sits inside a `<section>`.
