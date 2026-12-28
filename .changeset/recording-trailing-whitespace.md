---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a `.replay.yaml` recording being marked as edited by hand after an editor or pre-commit hook trims trailing whitespace. Recorded text with a line that ends in a space or tab is now written as one quoted line.
