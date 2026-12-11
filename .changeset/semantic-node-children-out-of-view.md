---
'e2e': patch
'@e2e-dev/core': patch
---

Add `SemanticNode.childrenOutOfView` to `@e2e-dev/core/engine` so engines can report omitted off-screen children (such as scrolled rows in a long list).

Agent screen listings render the count inline (e.g. `(1125 more out of view)`) so models know the list is truncated; `@e2e-dev/desktop` now sets it on long lists.
