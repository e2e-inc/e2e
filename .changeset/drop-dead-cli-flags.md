---
'e2e': minor
---

**Breaking:** `e2e mcp --headless` and `--artifacts <dir>` on `e2e run` and `e2e explore` are gone and fail as unknown options. `--headless` was a no-op since 0.18, and an MCP client config that still passes it now fails to connect: drop it, sessions are headless by default. `--artifacts` was already refused: pass `--output <dir>` instead, which holds the report and puts per-test artifacts under `<dir>/results/`. `--artifacts out/artifacts` becomes `--output out`; a directory whose parent is the project root or outside it becomes `--output .e2e`.
