---
'@e2e-dev/bidi': patch
---

A command sent while `@e2e-dev/bidi` reattaches to a browser through `reconnectEndpoint` is no longer sent once its operation timed out or was cancelled. Before, a `browser.goto` that timed out during the reconnect still navigated the page when the connection came back. Such a timeout now reports `OPERATION_TIMEOUT` instead of `ACTION_MAY_HAVE_COMMITTED`, since no input reached the page.
