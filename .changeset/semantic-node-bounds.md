---
'@e2e-dev/core': patch
---

Add an optional `bounds` field to `SemanticNode` for engines: the whole box of a node `locate` returns from inside a nested document, whose `rect` the frames around it clip. `boundingBox()` reports `bounds` in place of `rect`. See [Semantic nodes](https://e2e.com/docs/reference/engine#semantic-nodes).
