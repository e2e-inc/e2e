---
'e2e': patch
'@e2e-dev/core': patch
---

Fix an agent or `e2e mcp` action on the id of a removed node acting on an identical control that the same earlier observation listed under its own id, or that a later observation listed beside it, such as the `Delete` button of the next row. The action now fails with `LOCATOR_NOT_FOUND`.
