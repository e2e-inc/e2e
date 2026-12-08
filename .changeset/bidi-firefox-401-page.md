---
'@e2e-dev/bidi': patch
---

On Firefox, a page that answers `401` with `WWW-Authenticate: Basic` shows its `401` response when `basicAuth` doesn't cover it, as on Chromium. Firefox opened its own sign-in prompt that nothing closed, so the navigation hung until the test timed out.
