---
"@e2e-dev/dom": patch
---

Fix `screen.tree()` leaving out the value of custom sliders, spin buttons, progress bars, and meters, such as `<div role="slider" aria-valuenow="30">`. The tree now shows their `aria-valuetext` or `aria-valuenow` as `value=`, the value `inputValue()` reads.
