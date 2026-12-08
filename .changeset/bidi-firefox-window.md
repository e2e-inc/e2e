---
'@e2e-dev/bidi': patch
---

Headless Firefox starts with a window large enough for the default viewport: in its 1366 by 768 window, a tap in the bottom 30 pixels of a 720-pixel viewport reached nothing. Set `MOZ_HEADLESS_WIDTH` and `MOZ_HEADLESS_HEIGHT` to choose another size.
