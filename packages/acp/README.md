# @e2e-dev/acp

Run agent steps and `e2e explore` on a coding agent over the
[Agent Client Protocol](https://agentclientprotocol.com). The agent signs in
with its own login or API key, so e2e needs no model provider.

```bash
npm install -D @e2e-dev/acp
```

Set `agents.default.executor` to `acp({ command, args, env })` in `e2e.config.ts`.
Use the executable and arguments that start your agent in ACP mode over
stdio. Set `env` to add or override environment variables for the agent
process. For this example, install Devin CLI and run `devin auth login`.
Devin and Antigravity support is available from `@e2e-dev/acp` 0.1.6.

```ts
import type { E2EConfig } from 'e2e';
import { acp } from '@e2e-dev/acp';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ engine: web(), app: { url: 'http://localhost:3000' } }],
  agents: {
    default: {
      executor: acp({ command: 'devin', args: ['acp'], env: { DEVIN_MODEL: 'swe' } }),
    },
  },
} satisfies E2EConfig;
```

| Agent | Also install | Sign in | Executor |
| --- | --- | --- | --- |
| Devin | Devin CLI | `devin auth login` or `WINDSURF_API_KEY` | `acp({ command: 'devin', args: ['acp'] })` |
| Antigravity | Antigravity CLI | `agy acp --login` | `acp({ command: 'agy', args: ['acp'] })` |
| Claude Code | `@agentclientprotocol/claude-agent-acp` | `claude` or `ANTHROPIC_API_KEY` | `claudeCode()` |
| Codex | `@agentclientprotocol/codex-acp` | `codex login`, `CODEX_API_KEY`, or `OPENAI_API_KEY` | `codex()` |

For setup, troubleshooting, and the requirements for other agents, see
[Use your coding agent](https://e2e.com/docs/subscriptions#use-your-coding-agent).
