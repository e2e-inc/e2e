---
'@e2e-dev/web': patch
---

Fix `context.cookies()` dropping `partitionKey` from partitioned (CHIPS) cookies, so `context.setCookies(await context.cookies())` merged two cookies that differ only by partition into one. `Cookie` now has an optional `partitionKey`, and `setCookies` takes it, as Playwright's `addCookies` does.
