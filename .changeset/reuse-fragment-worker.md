---
'e2e': patch
---

Fix duplicate worker fixture setup when a Node.js `resolve` hook appends a parameter to an import like `./db.ts#primary`.

If the hook redirects such an import to `node_modules` or to a URL that is not `file:`, tests and suite hooks declared there are collected only for the first test file that imports it.
