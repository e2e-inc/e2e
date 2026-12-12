---
'e2e': patch
---

A test's `context.create()` and `create()` on a `launch()` context now share names: two contexts open at once in one test can't have the same one, whatever its case.

Close a context with `await using`: `await using guest = await context.create({ name: 'guest' })` closes it at the end of the block. On the test's own context it does nothing.
