---
'@e2e-dev/core': patch
'e2e': patch
---

Fold large screens in `e2e mcp` observations so hidden nodes and long sibling runs stay within 250 lines / 24,000 characters.

Runs of >12 same-role siblings keep the first 6, last 2, and any focused/selected node (controls fold past 60). Folded nodes keep their ids and remain readable via `run_code`; `agent.act` still sees every node.
