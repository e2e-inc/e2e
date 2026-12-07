---
"@e2e-dev/web": patch
---

A download whose suggested name runs past 64 characters keeps its extension, so a long `.txt` export is scanned for secret values like any shorter one. It used to lose the extension, be typed `application/octet-stream`, and be stored with filled secrets verbatim.
