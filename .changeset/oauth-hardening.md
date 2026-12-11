---
'e2e': patch
---

Harden `e2e login` and OAuth token refresh against malformed callbacks, control characters, redirects, and unsaved credentials.

`e2e login` ignores unparseable local callback requests and strips terminal control sequences before printing; token requests refuse redirects; `opencodeConsole()` restricts login to `https://opencode.ai`; and refreshed tokens stay active in memory and are shared across models reading `E2E_OAUTH_CREDENTIALS`.
