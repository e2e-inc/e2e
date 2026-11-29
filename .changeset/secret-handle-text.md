---
'@e2e-dev/core': patch
---

A secret handle throws `INVALID_ARGUMENT` when made a string, where it became `"[object Object]"` and `fill()` typed that text into the app. Given to a locator, a matcher, or where a call's options go, it now says the secret is a handle with no text to match, where the error spoke of a pattern of type object or of unknown options keys.
