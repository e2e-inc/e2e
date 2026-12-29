---
"@e2e-dev/mobile": patch
---

After `app.install()` replaces the running pinned app, the next `app.open()` or `screen.navigate()`, or a link the agent opens, starts it fresh, with the target's `app.launchArguments` and `app.permissions`. `app.open()` also takes its own without `restart: true`.
