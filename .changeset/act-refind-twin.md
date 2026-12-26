---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `agent.act` tapping the next row's control of the same name, such as its Delete button, in many cases after an earlier action of the same reply removed the target's row. The model now gets `LOCATOR_NOT_FOUND`. It can still tap the next row when only the current row showed the control, or when rows or their test ids are renumbered, as "Item 1" and "Item 2".
