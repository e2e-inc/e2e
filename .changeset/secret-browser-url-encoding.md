---
'e2e': patch
'@e2e-dev/core': patch
---

Fix secret redaction missing a value in a URL query or fragment once the browser percent-encodes it, such as `%27` for an apostrophe, whether the app put the value in raw or with `encodeURIComponent`. Model prompts, terminal output, reports, and traces now show `<secret:name>` for it.
