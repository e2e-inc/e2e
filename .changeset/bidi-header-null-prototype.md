---
'@e2e-dev/bidi': patch
---

A request or response header named after a member of `Object.prototype`, such as `constructor`, reads as the value the browser sent. Its value began with `function Object() { [native code] }`, and a `__proto__` header was dropped from `route.fetch()`'s response.
