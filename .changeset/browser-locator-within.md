---
'@e2e-dev/web': patch
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
---

Add `{ within }` to `screen.locator(selector, { within })` to scope CSS or XPath queries inside another locator.

```ts
const price = screen.locator('td.price', { within: row });
```

`within` accepts any locator on the same screen and preserves its frame. Passing a non-object second argument to `screen.locator` (such as `selectors.map(screen.locator)`) or any second argument to `frame.locator` now throws `INVALID_LOCATOR`.

For engine authors: custom locator expressions accept optional `scope`, `customLocator(screen, expression, { within })` scopes an engine locator, and `@e2e-dev/web` now requires `@e2e-dev/core` and `e2e` 0.27.0+. See [locator](https://e2e.com/docs/reference/web#locator).
