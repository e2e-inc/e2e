---
'@e2e-dev/mobile-experimental': patch
---

Preserve Android Keystore keys during `context.storage.clear()` on debuggable apps (`run-as`) and rooted devices (`su 0`) by wiping `/data/user`, `/data/user_de`, and external app directories plus resetting permissions instead of calling `pm clear`, falling back to `pm clear` when neither is available.
