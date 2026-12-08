---
'@e2e-dev/bidi': patch
---

`filter({ has })` and `filter({ hasNot })` take an inner locator built through the same `frameLocator` as the filtered one, as `@e2e-dev/web` does. `frame.locator('li').filter({ has: frame.locator('b') })` failed with `FRAME_NOT_FOUND`, since the engine looked for the frame again inside the frame's own document.
