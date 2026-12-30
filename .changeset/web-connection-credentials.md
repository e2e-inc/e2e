---
'@e2e-dev/web': patch
---

Fix `web({ connect })` and hosted browser connection errors showing tokens from the endpoint URL. They now name only its origin.

Malformed link URLs on the observed screen now show only their scheme, so they carry no username or password.
