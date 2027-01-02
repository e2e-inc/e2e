---
'e2e': patch
---

Add `lock` to keep tests that share a resource from overlapping across workers
and targets in one run.

```ts
import { expect, test } from 'e2e';

test('exports May', { lock: 'exports' }, async ({ request }) => {
  expect(await request.post('/api/exports', { json: { month: 'May' } })).toBeOK();
  const latest = await request.get('/api/exports/latest');
  expect(await latest.json()).toMatchObject({ month: 'May' });
});
```

See [lock](https://e2e.com/docs/reference/test#lock).
