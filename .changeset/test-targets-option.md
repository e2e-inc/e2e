---
'e2e': patch
'@e2e-dev/core': patch
---

Add a `targets` option on `test()` and `describe()` to restrict tests to specific config targets by name.

```ts
test('two users', { targets: ['chromium'] }, async ({ screen }) => { /* ... */ });
```

Distinguishes targets that share a platform (such as multiple browsers or viewports). Unmatched targets report `target-unavailable`; undeclared target names fail with `COLLECTION_ERROR`.
