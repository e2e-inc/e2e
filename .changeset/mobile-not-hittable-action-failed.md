---
"@e2e-dev/mobile": patch
---

Fix an action on a control that is not hittable failing with `ENGINE_FAILURE`. It now fails with `ACTION_FAILED`, since nothing was sent to the app.
