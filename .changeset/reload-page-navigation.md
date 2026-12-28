---
'@e2e-dev/web': patch
---

Say where the page went when its own navigation replaces a `screen.navigate()`, or a `screen.reload()` on Firefox and WebKit.

The `ACTION_FAILED` message used to say only `net::ERR_ABORTED`. It now ends with `the page replaced it with its own navigation to <url>`, without the query string.
