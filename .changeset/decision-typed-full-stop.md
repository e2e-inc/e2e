---
'@e2e-dev/decision': patch
---

Fix `decisionExecutor()` sometimes typing the full stop that ends an instruction: `Add a todo named Buy coffee.` now always types `Buy coffee`. Quote a value to keep its full stop, as in `Type "Done." into the note field`.
