---
'e2e': patch
---

Extend `toHaveScreenshot` to compare a saved PNG with a reference PNG
without capturing the screen again.

```ts
import { readFile } from 'node:fs/promises';
import { expect } from 'e2e';

const actual = await readFile('artifacts/drawer.png');
const reference = await readFile('references/drawer.png');
await expect(actual).toHaveScreenshot(reference);
```

See [Compare saved screenshots](https://e2e.com/docs/visual-testing#compare-saved-screenshots).
