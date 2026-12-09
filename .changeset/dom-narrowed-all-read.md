---
"@e2e-dev/dom": patch
---

An `all` read takes `only`, a set of elements to list in place of every element. It lists each of them, when the whole read would, with the same projection, flags, and order, under its nearest listed ancestor, and does not walk a subtree with none of them. A browser engine can then resolve a locator from its matches without reading the whole page.
