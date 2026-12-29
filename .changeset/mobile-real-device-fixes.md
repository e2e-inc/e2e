---
'@e2e-dev/mobile': patch
---

Fix three failures on physical phones. On Android, `context.alert()` and the agent's `alert` tool wait for the alert to show and stop moving before tapping its button, so a permission sheet that is still sliding in is no longer missed. `app.open()` and a `screen.navigate()` that starts the app wake and unlock an Android device whose screen is off or locked, and fail with `TEST_SETUP_FAILED` when the lock asks for a PIN, pattern, or password. On a physical iPhone the keyboard leaves the screen for about a second after typing and then returns; `screen.keyboard.dismiss()` right after `fill()` now waits for it and drags it away instead of returning with the keyboard about to come back.
