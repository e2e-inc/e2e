---
'@e2e-dev/desktop': patch
---

On macOS without `physicalInput`, `press` now does Select All, Copy, Cut, and Paste (`ControlOrMeta+a`, `+c`, `+x`, `+v`) in the focused text field of an app in the background, and leaves the app there. Before, the key did nothing, or `press` failed because the app disables those menu items in the background. Copy and Cut keep the selected text for the test or `e2e mcp` session and never write the system clipboard; Paste inserts that text and never reads the clipboard. With nothing selected, nothing copied, or a password field, `press` fails with `ACTION_FAILED` and sends nothing.
