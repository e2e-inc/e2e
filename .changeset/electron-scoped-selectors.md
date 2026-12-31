---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/electron': patch
---

Add `{ within }` to `screen.locator()` on `electron()`, and run a selector in `filter({ has, hasNot })` from each element it filters, as `web()` does. Selectors such as `:scope > .tag` now match under each candidate, and `#cart .tag` no longer reaches an ancestor outside it. For engines, `resolveExpression()` now passes the elements a custom node runs from to its `custom` option as a fourth `scopes` argument.

```ts
await expect(screen.locator('.price', { within: screen.getByRole('row', { name: 'Ada' }) })).toHaveText('$12');
```

See [locator](https://e2e.com/docs/reference/electron#locator).
