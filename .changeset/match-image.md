---
'e2e': patch
---

Add `expect(actual).toMatchImage(reference)` to compare two PNGs a test already has, such as a saved screenshot, a chart, or an export.

```ts
import { readFile } from 'node:fs/promises';
import { expect } from 'e2e';

const actual = await readFile('artifacts/drawer.png');
const reference = await readFile('references/drawer.png');
await expect(actual).toMatchImage(reference, { maxDiffPixels: 10 });
```

See [`toMatchImage`](https://e2e.com/docs/reference/expect#tomatchimage).
