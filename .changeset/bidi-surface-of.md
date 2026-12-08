---
'@e2e-dev/bidi': patch
---

`surfaceOf(engine)` returns the live browser behind a `bidi()` handle, as `@e2e-dev/web`'s `surfaceOf` does: the active tab's browsing context, the attempt's user context, and `send` and `on` over the engine's WebDriver BiDi session. Unstable: it exposes the protocol the engine drives.
