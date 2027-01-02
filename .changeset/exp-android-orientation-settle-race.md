---
'@e2e-dev/mobile-experimental': patch
---

Prevent Android `context.setOrientation()` from returning mid-rotation animation by raising the settle window to 150 ms / 2 s and retrying once when an early settle observes zero frames during the pre-animation pause.
