---
'@e2e-dev/web': patch
---

Add `E2E_CHROMIUM=e2e` to run headless Chromium on the patched `e2e-browser` build instead of Chrome for Testing.

```bash
E2E_CHROMIUM=e2e npx @e2e-dev/web install chromium
E2E_CHROMIUM=e2e npx e2e run
```

See [Installing browsers](https://e2e.com/docs/reference/web#installing-browsers).
