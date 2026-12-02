---
'@e2e-dev/mobile': patch
---

Add `keepSessionsOpen` to `mobile()`: the run leaves its agent-device sessions open when it ends, so the app keeps running in the foreground and the next run under the same session name resumes it. It applies to local devices; a device provider's sessions and an unnamed `launch()` host's still close.
