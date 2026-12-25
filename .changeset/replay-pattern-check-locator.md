---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` refusing a `pattern` replay check on a generated number, such as an `Order #{integer}` heading, when the screen has other elements of the same role.

A `pattern` check now accepts the slot in `name` too, and a recording uses it when the element's own name follows the pattern.
