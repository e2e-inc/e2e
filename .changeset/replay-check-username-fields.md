---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` never caching a step that it verified on a username field, such as an input with `autocomplete="username"`. A check on a username field is now recorded and replayed. Password and one-time-code fields are still refused.
