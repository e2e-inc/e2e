---
'e2e': patch
'@e2e-dev/core': patch
---

Add Jest/Playwright value matchers (`toThrow`, `toStrictEqual`, `toContainEqual`, `toBeInstanceOf`, `expect.closeTo`) and promise modifiers (`.resolves`, `.rejects`) to `expect()`.

```ts
await expect(loadOrder(-1)).rejects.toThrow('no such order');
expect(result).toStrictEqual({ total: expect.closeTo(19.99, 2) });
```

Works with `.not`, `expect.soft`, and `expect.poll` (`.resolves`/`.rejects` work with `.not` and `expect.soft`). See [Value matchers](https://e2e.com/docs/reference/expect#value-matchers).
