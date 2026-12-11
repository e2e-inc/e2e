---
'@e2e-dev/electron': patch
---

Fix `electron.mouse.wheel()` resolving before hidden Linux windows (`show: false`) receive the wheel event.

The call now waits for the window's next rendered frame so immediate scroll assertions see the updated position.
