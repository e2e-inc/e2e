---
'@e2e-dev/bidi': patch
---

Support hosted `BrowserProvider` instances in `bidi({ browser })` (worker and attempt scopes, CDP handshake headers, and provider video recording via `artifacts.startVideo`/`stopVideo`), direct remote attachment via `bidi({ connect: { cdpEndpoint, reconnectEndpoint? } })` with automatic session-state replay on reconnect, and `viewport: null` for window-sized pages.
