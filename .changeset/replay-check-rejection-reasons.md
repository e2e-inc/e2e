---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` steps that stayed uncached because the agent could not tell which replay check was rejected.

The rejection now names the check and the reason, such as a node in a row without a test ID, so the agent can correct that check and keep the rest.
