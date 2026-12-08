---
'@e2e-dev/bidi': patch
---

The chromium-bidi mapper process gets a hosted browser's CDP URL through its environment, not its command line, so an access key in the URL does not show in the machine's process list.
