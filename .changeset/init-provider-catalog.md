---
'e2e': patch
---

Add Claude Code and Codex options (`--gateway claude-code`, `--gateway codex`) and a searchable model picker (`--model <id>`) to `e2e init`.

Claude Code and Codex scaffold an `@e2e-dev/acp` executor with its adapter. The provider catalog now lives in `providers.json` and is also fetched from GitHub so new providers appear without a release.
