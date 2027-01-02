---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByPlaceholder()` returning duplicate ambiguous matches on wrapped inputs (such as Android Material `SearchBar` or `TextInputLayout`) by preferring the editable input node.
