---
'@e2e-dev/mobile': patch
---

Fail `app.open()`, `app.restart()`, `app.clearState()`, `context.openApp()`, `context.openLink()`, and `context.setPermission()` for an app that agent-device reports as not installed as `TEST_SETUP_FAILED`, with a message that names the app and how to install it. Before, agent-device's CLI advice (`Run install before open`) reached the test. A launch of a missing dotted iOS bundle id on a simulator with no permission to set or on a physical iPhone without `relaunch`, and an Android `openLink` bound to a missing package, are still `ENGINE_FAILURE`: agent-device reports them as `COMMAND_FAILED`.
