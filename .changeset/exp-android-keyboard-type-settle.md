---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.keyboard.type()` on Android resolving before asynchronously committed keystrokes (such as in Chrome/WebView textareas) appear in immediate `inputValue()` reads.
