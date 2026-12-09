---
'@e2e-dev/bidi': patch
---

The `browser` fixture of a `bidi()` target gains the web engine's network members: `route`, `unroute`, `unrouteAll`, `waitForRequest`, `waitForResponse`, `setNetwork('offline')`, and `goto({ waitUntil: 'networkidle' })`, with the same names and behavior as on `@e2e-dev/web` (routes run newest first, `fallback()` passes a request down the chain, and a CORS preflight for a routed request is answered for you). `waitForRequest` and `waitForResponse` hear every tab of the attempt, background screens included. The app log now has a line for each failed request and each 4xx or 5xx response. On Firefox, `route.continue({ url })` fails with `UNSUPPORTED_CAPABILITY`, since Firefox can't send a held request to another URL.
