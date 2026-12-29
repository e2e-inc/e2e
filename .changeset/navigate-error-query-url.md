---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `screen.navigate()` replacing the failure message with `navigation to <path> failed` when the URL has a query or fragment. A route handler's assertion message now shows for any URL, unless the message repeats the query or fragment.
