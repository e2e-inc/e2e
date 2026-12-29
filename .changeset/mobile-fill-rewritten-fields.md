---
'@e2e-dev/mobile': patch
---

Fix `fill` failing with `ENGINE_FAILURE` on a field whose app rewrites the text, such as a length limit that keeps the first characters. When the text it reads back could also be a typing failure, `fill` clears the field, types once more, and passes if the same text comes back; a field left empty, unchanged, or different on each try fails with `ACTION_FAILED` and names what it showed.

Fix `screen.keyboard.type()` and `locator.pressSequentially()` on Android handing the app the whole text at once. They now type one key at a time, as on iOS, so a code typed into one-character boxes that move focus fills every box.
