---
'@e2e-dev/bidi': patch
---

Strip comments and indentation from the serialized page library once at module load, cutting the payload sent on each document install nearly in half.
