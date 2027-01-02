---
'e2e': patch
---

Fix `e2e init` for `next dev --experimental-https`. Start the HTTPS server yourself and set `APP_URL` locally. CI still serves a production build when the scripts match.
