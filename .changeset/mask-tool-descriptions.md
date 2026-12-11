---
"@e2e-dev/core": patch
"e2e": patch
"@e2e-dev/acp": patch
---

Mask registered secrets as `<secret:name>` inside tool descriptions, input schema `description`/`title`/`$comment` fields, and `agent.extract` schemas before sending them to models or ACP agents.

Schemas nested too deeply to walk fail with `POLICY_DENIED` before the request. Tool names, property names, enums, defaults, and examples are still sent as written. See [Where redaction stops](https://e2e.com/docs/reference/security#where-redaction-stops).
