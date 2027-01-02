---
'@e2e-dev/mobile-experimental': patch
---

Fix `context.clipboard()` returning an empty string on an Android device locked with a PIN, a pattern, or a password, and typing text that no key types, such as emoji, emptying the clipboard there. Both now fail and say to unlock the device. Android screenshots also use less memory on the device.
