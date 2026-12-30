---
'@e2e-dev/mobile': patch
---

Fix cached `agent.act()` steps missing when a build's bundle id differs from the recorded one. Set the same `appIdentity` on the target or in `launch(engine, { appIdentity })` to replay recordings across build flavors such as `com.example.app.dev` and `com.example.app.pr123`.
