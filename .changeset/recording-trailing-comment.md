---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a comment below the checksum line of a `.replay.yaml` recording marking the file as edited by hand, which stopped e2e from refreshing or evicting it.
