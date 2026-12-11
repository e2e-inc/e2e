---
'@e2e-dev/electron': patch
---

Fix `electron.keyboard.down()` and `electron.mouse.down()` state across window switches and tighten Electron launch flag validation.

Held keys and buttons now persist across windows until `up()` or window closure, propagate into `mouse.wheel()`, keep `Shift` held if `ShiftRight` remains down after releasing `ShiftLeft`, and release cleanly on long-press/drag. Launch checks now also reject single-dash or `/` engine-owned switches, `--inspect-brk-node`, `--inspect-port`, `--debug-port`, `--inspect-publish-uid`, and invalid env var names.
