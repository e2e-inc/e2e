---
'@e2e-dev/bidi': patch
---

`body()`, `text()`, and `json()` of a response a `bidi()` wait returns each fail with `ACTION_FAILED` after `config.actionTimeout`, as on `web()`, instead of waiting as long as the server takes to finish the body. Inside a wait's predicate, a read shares the wait's timeout.
