---
'@e2e-dev/core': patch
'e2e': patch
---

In `run_code`, a secret's exact value, filled alone, is drafted as `credentials.user(...).password` or `secrets.get(...)`. A line with a secret anywhere else (changed, inside other text, in a locator or a pattern, in a function, given to another call), or on what such a line returned, still runs, is always listed with why it has no test line, and leaves itself, redacted, in the draft as a comment, every line of it.
