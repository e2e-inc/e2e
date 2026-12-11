---
'@e2e-dev/core': patch
'e2e': patch
---

Fix importing `e2e.config.ts` during test collection crashing with `SECRET_UNAVAILABLE` when the config uses `secrets.get(name)`.

`secrets.get(name)` now returns a pure opaque `Secret` handle validated at point of use (`app.basicAuth`, `locator.fill`, agent `params`), and coercing a handle to a string or JSON consistently throws `INVALID_CONFIG`.
