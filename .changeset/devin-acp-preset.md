---
"@e2e-dev/acp": patch
"@e2e-dev/core": patch
---

Run e2e agent steps through Devin CLI with `acp({ command: 'devin', args: ['acp', '--model', 'swe'] })`. Sign in with `devin auth login` or set `WINDSURF_API_KEY`, which e2e redacts from its output.

The ACP executor falls back to stdio MCP when the agent does not advertise HTTP support. It recognizes structured tool names scoped to the server for the current session. Run Antigravity CLI with `acp({ command: 'agy', args: ['acp'] })` after signing in with `agy acp --login`. e2e redacts `GEMINI_API_KEY` from its output.
