---
'@e2e-dev/mobile': patch
---

Fix cached `agent.act()` steps missing with `wrong-context` on every build whose bundle id differs from the recorded one.

A step's location now names the app under test `app` (`app / Settings`) instead of its bundle id, while any other app keeps its own bundle id. Set the same `appIdentity` on the target or in `launch(engine, { appIdentity })` to replay one recording across build flavors such as `com.example.app.dev` and `com.example.app.pr123`.

Existing mobile recordings miss once and are recorded again.
