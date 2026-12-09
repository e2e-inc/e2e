---
'@e2e-dev/bidi': patch
---

`bidi()` runs on hosted and already running Chromium. `bidi({ browser: provider })` takes the same `BrowserProvider` as `web({ browser })` (`@e2e-dev/kernel`, `@e2e-dev/notte`, `@e2e-dev/browser-run`, `@e2e-dev/smol`, and the web entries of `@e2e-dev/testmu`, `@e2e-dev/revyl`, and `@e2e-dev/e2b`), in `worker` or `attempt` scope, with `cdpHeaders` on the handshake and the provider's `record` as the attempt's video. `bidi({ connect: { cdpEndpoint, reconnectEndpoint? } })` attaches to a Chromium over its DevTools endpoint. A browser per attempt reattaches to the same browser when the connection drops mid-attempt, through the lease's `reconnectEndpoint`, or its `cdpEndpoint` again where the provider allows a second connection. `bidi({ browser: 'webkit' })` is a config error that points to `web()`, since WebKit has no WebDriver BiDi endpoint.
