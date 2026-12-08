---
'@e2e-dev/bidi': patch
---

On Firefox, `body()`, `text()`, and `json()` of a response a `bidi()` wait returns fail with `ACTION_FAILED` when Firefox doesn't hand over a body the response had, such as a `text/plain; charset=iso-8859-1` one, instead of returning an empty body.
