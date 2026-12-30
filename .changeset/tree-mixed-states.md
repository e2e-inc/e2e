---
"@e2e-dev/core": patch
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` showing a mixed checkbox or toggle button like an unchecked one. It now reads `[mixed]`, `SemanticNode.states.mixed` marks it, and a replayed `checked` or `unchecked` check no longer passes on it.
