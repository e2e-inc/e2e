---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the cache info of `agent.assert` steps that called the judge without saying why.

A retry now reports `retry` instead of `end-mismatch` or nothing. An invalid edit of an assertion recording reports what is wrong with the file. A passing assertion whose judge named no usable replay check reports `no-change`, so the run summary counts it as not saved.
