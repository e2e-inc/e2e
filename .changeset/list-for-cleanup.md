---
'@e2e-dev/core': patch
'e2e': patch
---

Add the optional engine method [`screens.listForCleanup`](https://e2e.com/docs/reference/engine#screens), which releases closed screens in the background. Reuse `list` if it only reads open windows and never starts connection recovery.

```diff
   screens: {
     list,
+    listForCleanup: list,
```
