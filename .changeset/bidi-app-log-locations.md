---
'@e2e-dev/bidi': patch
---

The app log of a `bidi()` target now says where a console message came from (`(at <url>:<line>)`) and where an uncaught error was thrown (`at <function> (<url>:<line>:<column>)`), as on `@e2e-dev/web`. `console.debug` output and the browser's own "Failed to load resource" echo are left out, since the failed request is logged by itself.
