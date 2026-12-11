---
'e2e': patch
---

Update `e2e mcp` instructions and `open_session` to advertise opening local desktop apps without a config file, and add the `desktop-computer-use` skill.

Coding agents can now open apps directly via `open_session {engine: "@e2e-dev/desktop", app: {bundleId: "<app>"}}` and follow `npx skills add e2e-inc/e2e --skill desktop-computer-use`.
