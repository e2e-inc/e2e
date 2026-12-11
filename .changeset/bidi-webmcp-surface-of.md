---
'@e2e-dev/bidi': patch
---

`context.webmcp` (and the deprecated `browser.webmcp`) lists and calls tools a page registers through WebMCP, with `bidi({ webmcp: true })` launching Chromium or Firefox with WebMCP enabled. `surfaceOf(engine)` returns the live WebDriver BiDi surface (`context()`, `userContext()`, `send`, `on`) bound to the open handle.
