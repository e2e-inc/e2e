---
'@e2e-dev/core': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/mobile': patch
'e2e': patch
---

Improve engine isolation across navigation and startup:

- Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify connection failures directly (including Firefox `NS_ERROR_*` and WebKit errors via `@e2e-dev/dom`) and core attaches its recovery hint without parsing Chromium/Node error text.
- Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and unify `navigationLabel` across HTTP(S) URLs and bare custom-scheme deep links, letting `@e2e-dev/mobile` drop its custom `screen.navigate` wrapper.
- Unify MCP `open_session` and `explore` startup through `openInitialApp` instead of the `launchesPinnedApp` heuristic, calling `app.open()` whenever the engine implements `openApp` and treating `APP_URL_REQUIRED` without `app.url` as nothing to open yet.
