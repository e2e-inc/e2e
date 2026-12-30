---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the agent's `navigate` tool opening a URL with credentials written without slashes, such as `http:user:pass@host`, when `app.url` is on another scheme. It now fails with `POLICY_DENIED` like `http://user:pass@host`.
