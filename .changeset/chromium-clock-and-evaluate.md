---
'@e2e-dev/web': patch
---

Preserve `-0` in top-level and nested `screen.evaluate()` arguments on Chromium, and prevent replayed `context.clock.pauseAt()` calls from racing millisecond ticks across navigations.
