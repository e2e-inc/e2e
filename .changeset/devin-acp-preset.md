---
"@e2e-dev/acp": patch
"@e2e-dev/core": patch
---

Run e2e agent steps through Devin CLI with `acp({ command: 'devin', args: ['acp', '--model', 'swe'] })`. Sign in with `devin auth login` or set `WINDSURF_API_KEY`, which e2e redacts from its output.

The ACP executor falls back to stdio MCP when the agent does not advertise HTTP support. Tool approval requires an MCP tool identity scoped to the current session. e2e redacts `GEMINI_API_KEY` from its output.
