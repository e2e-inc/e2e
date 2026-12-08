---
'e2e': patch
---

`e2e init --engine web,bidi` scopes each example test to its own target with `targets`, since both targets drive the `web` platform and `platforms: ['web']` ran each example on both.
