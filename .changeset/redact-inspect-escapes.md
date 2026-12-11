---
'e2e': patch
'@e2e-dev/core': patch
---

Fix secret redaction missing values printed by `console.log` when the secret contains mixed quotes (`'`, `"`, `` ` ``) or control characters.

See [Secrets](https://e2e.com/docs/reference/security).
