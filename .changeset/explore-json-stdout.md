---
'e2e': patch
---

Fix `e2e explore --reporter json` emitting invalid JSON on stdout when `e2e.config.ts` logs during load.

Config logs are now sent to stderr and redacted once config secrets are loaded.
