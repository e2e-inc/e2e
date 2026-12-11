---
"@e2e-dev/acp": patch
"@e2e-dev/core": patch
---

Add `devin()` and `antigravity()` ACP presets for running agent steps on Devin CLI and Antigravity CLI.

```ts
import { antigravity, devin } from '@e2e-dev/acp';

agents: {
  devin: { executor: devin({ model: 'swe' }) },
  agy: { executor: antigravity() },
}
```

Authenticate with `devin auth login` (or `WINDSURF_API_KEY`) and `agy acp --login`. Also adds stdio MCP fallback when an ACP agent lacks HTTP MCP support, scopes tool approval to the session, and redacts `WINDSURF_API_KEY` and `GEMINI_API_KEY`.
