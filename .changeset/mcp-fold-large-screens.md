---
'@e2e-dev/core': patch
'e2e': patch
---

`e2e mcp` folds large screens. In `observe`, the first screen, and the whole screen an action result shows after a large change, a node the app reports hidden is counted, not listed, and a run of more than 12 siblings with one role keeps its first 6 and last 2 and any member that holds the focus or a selection (controls fold only past 60). The listing stops at 250 lines or 24,000 characters, and its header says how many nodes it shows; a screen within those limits that folding would not make shorter is listed whole. Folded nodes keep their ids, action results still report their changes, and `run_code` reads them. `open_session` now lists the first screen, so a session needs no `observe` before its first action. On TextEdit's open panel (1,639 nodes), `observe` drops from 78,947 to 4,245 characters. The testing agent (`agent.act`) still sees every node.
