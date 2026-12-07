---
"@e2e-dev/acp": patch
"@e2e-dev/core": patch
---

Add `devin()` to run e2e agent steps through Devin CLI. Pass `devin({ model: 'swe' })` to let Devin resolve the model alias. Sign in with `devin auth login` or set `WINDSURF_API_KEY`, which e2e redacts from its output.
