---
'e2e': patch
---

Cut `e2e session` CLI startup cost by avoiding `zod` and config-loader imports on the daemon client path.
