---
'@e2e-dev/bidi': patch
---

A browser per attempt on `bidi()` (a provider with `scope: 'attempt'`, or `connect` with `reconnectEndpoint`) runs the attempt in the browser's default user context, on its first tab, as `web()` does, instead of a new user context and tab beside it. A provider that refuses new contexts, such as Notte, now works, and a profile the service loads into the default context, such as Kernel's, applies. `app.clearState()` and saved sessions there fail with `UNSUPPORTED_CAPABILITY`, as on the web engine, since both replace the user context.
