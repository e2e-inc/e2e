---
"e2e": patch
---

Fix value matcher failures that printed buffers, data views, URL search params, headers, form data, and a nested `RegExp` as `{}`. The values of `authorization`, `proxy-authorization`, `cookie`, and `set-cookie` headers are shown as `[redacted]`.
