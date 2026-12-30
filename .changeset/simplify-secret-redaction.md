---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Redact only whole secret values, as written, JSON-escaped, or URL-encoded.

Redaction no longer matches parts of a value, base64, other letter cases, HTML escapes, or `console.log` escapes, so it leaves unrelated text alone: a secret `customer-83910` no longer masks the word `customer`. The engine redactions `app.basicAuth` registers still cover its `Authorization` header.

- Text is redacted once, as it's captured. A value a secret provider returns later isn't masked in steps already recorded.
- Provider keys are read from the environment when the run starts and after the config loads.
- Output a config prints while it loads shows right away, and also when the load fails.
- Text downloads over 16 MiB are kept as served and labeled `redaction: 'incomplete'`.

#### Migration

Declare a value your app prints separately, such as the password inside a database URL, under `secrets`.

```diff
  export default {
+   secrets: { dbPassword: process.env.DB_PASSWORD },
    targets: [{ engine: web({ app: { service: api } }) }],
  };
```

For a provider key a test loads itself, call `registerProviderKey(name, value)` from `e2e/agent`. See [Redaction](https://e2e.com/docs/reference/security#redaction).
