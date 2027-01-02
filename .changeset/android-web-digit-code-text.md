---
'@e2e-dev/mobile-experimental': patch
---

Fix text entry on Android. `fill()` in a web page now keeps to `maxlength` and fires `input` events in `contenteditable` elements, and fails when a number, phone, or date field drops the text. `keyboard.type()` and `pressSequentially()` fill one-character code boxes in order, and enter text as written under a Japanese, Korean, or Chinese keyboard.
