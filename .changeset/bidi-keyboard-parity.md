---
'@e2e-dev/bidi': patch
---

The keyboard presses keys as `@e2e-dev/web`'s does. A numpad key is its navigation key unless Shift is held (`NumpadDecimal` is Delete, `Shift+Numpad1` types `1`). `CapsLock`, `F13` to `F24`, `ContextMenu`, `PrintScreen`, `NumLock`, `ScrollLock`, and the media keys press on Chromium; on Firefox they fail with `UNSUPPORTED_CAPABILITY`. On macOS, Chromium runs the text editing command a chord is bound to, such as `Shift+Control+Alt+KeyB`, and the page reads the key as the character it types (`key: "B"`, `code: "KeyB"`). A character a US keyboard does not type (`ё`, an emoji) is refused by `browser.keyboard.press`, `down`, and `up` with `Unknown key: "ё"`, as on the web; `browser.keyboard.type`, a node's `press`, and the agent's still type it.
