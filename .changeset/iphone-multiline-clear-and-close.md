---
'@e2e-dev/mobile-experimental': patch
---

Fix `clear()` failing with "the field lost the focus" on a multiline React Native field on iOS, and `fill()` not checking the text that such a field took while it was empty. `app.close()` is also faster on a physical iPhone or iPad.
