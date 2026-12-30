---
'e2e': patch
'@e2e-dev/core': patch
---

Fix credentials showing in run output: a string given for a `credentials` entry in `e2e.config.ts` is no longer quoted in the config error, and the `navigated to` lines in reports and traces leave out URL userinfo, query strings, and fragments other than a hash route such as `#/settings`.

Secrets also stay redacted in run notices, test filter reasons, and agent step summaries whose color codes, line breaks, or extra spaces are cleaned up.
