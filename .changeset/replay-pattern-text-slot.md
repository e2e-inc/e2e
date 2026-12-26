---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` refusing a `pattern` replay check on a generated number in plain text, such as an `Order #{integer} confirmed` paragraph.

A `pattern` check now accepts the slot in `text` too, and a recording uses it for an element that has no role.
