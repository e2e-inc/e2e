---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Fix `file:` app observations classifying child frames by pre-read URL instead of the document actually read.

Child frames are now read only while blank or `srcdoc`, and observations report the local file that was actually read.
