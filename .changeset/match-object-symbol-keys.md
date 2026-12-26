---
'e2e': patch
---

Fix `toMatchObject` ignoring the symbol-keyed properties of the expected object, so a missing or different value under a symbol key passed. These now compare as `toEqual` and Jest compare them.
