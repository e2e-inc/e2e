# @e2e-dev/acp

Run agent steps and `e2e explore` on a coding agent over the
[Agent Client Protocol](https://agentclientprotocol.com). The agent signs in
with its own login or API key, so e2e needs no model provider.

```bash
npm install -D @e2e-dev/acp @agentclientprotocol/claude-agent-acp
```

```ts
import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { claudeCode } from '@e2e-dev/acp';

export default {
  targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }],
  agents: { default: { executor: claudeCode({ model: 'sonnet' }) } },
} satisfies E2EConfig;
```

- `claudeCode()` starts Claude Code through `@agentclientprotocol/claude-agent-acp`.
  Sign in with `claude` or set `ANTHROPIC_API_KEY`.
- `codex()` starts Codex through `@agentclientprotocol/codex-acp`.
  Run `codex login` or set `OPENAI_API_KEY`. Codex saves the key as its login
  if it has none.
- `acp({ command, args, env })` starts an ACP command. For Devin, install the
  CLI and run `devin auth login` or set `WINDSURF_API_KEY`. Use
  `acp({ command: 'devin', args: ['acp', '--model', 'swe'] })` as the executor.
  For Antigravity, sign in with `agy acp --login` and use
  `acp({ command: 'agy', args: ['acp'] })`.

The runner records every action, so steps replay from the cache without the
agent. See the [guide](https://e2e.com/docs/subscriptions#use-your-coding-agent) for options,
containment, and limits.
