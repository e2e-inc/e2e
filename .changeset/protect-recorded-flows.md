---
e2e: patch
'@e2e-dev/core': patch
---

Enforce `cache.store.writable: false` when writing or evicting cached recordings. Prevent a test attempt from replacing an existing recording if the attempt or its cleanup fails. This rule covers recordings found during replay or when updating the cache, even when an earlier check passed. A failure that `test.fail` expects does not count as a failed attempt. In a standalone `@e2e-dev/core` session, a caught agent step failure also blocks replacing existing recordings from earlier steps.

Canceling a run discards pending cache changes, including recordings from completed tests in an unfinished serial group.
