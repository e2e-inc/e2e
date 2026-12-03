---
"e2e": patch
"@e2e-dev/core": patch
---

Keep ports assigned to apps that request port 0 reserved until their commands start. Other local processes can no longer take those ports while e2e prepares the run, though one can still take a port in the moment between its release and the app's own bind.
