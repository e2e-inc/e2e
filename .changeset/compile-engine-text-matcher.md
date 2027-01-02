---
'@e2e-dev/core': patch
'e2e': patch
---

Add `compileTextMatcher` so engines can reuse one text pattern across many nodes.

```ts
import { compileTextMatcher, toTextPattern } from '@e2e-dev/core/engine';

const matches = compileTextMatcher(toTextPattern(/total/i));
const totals = ['Tax', 'Order total'].filter(matches);
```

See [text patterns](https://e2e.com/docs/reference/engine#text-patterns).
