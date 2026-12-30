---
'@e2e-dev/core': patch
'e2e': patch
---

Keep test and group titles out of `agent.assert` (including `explore: true`),
`agent.waitFor`, and `agent.extract` prompts so a descriptive title cannot
suggest a verdict. The built-in `agent.act` still sees the title.
