---
'e2e': patch
---

A `test.each` or `test.for` table, or a `test.skipIf` or `test.runIf` condition, that wraps onto more lines now reports its tests at the line the call opens on, the line `file:line` selects. Before, they pointed at the `])(` line. A registrar kept in a variable and called later still reports each call's own line.
