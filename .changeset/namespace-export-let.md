---
"e2e": patch
---

Refuse a TypeScript `namespace` that exports a `let` or `var`, naming its file and line. It used to load, and reads from outside the namespace kept the first value after the namespace changed it.
