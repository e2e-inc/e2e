---
"e2e": patch
"@e2e-dev/core": patch
---

Allow configured agent tools in `agents.<name>.tools` to read running project `services`.

Define a tool as a factory function to call a configured service during `agent.act`:

```ts
agents: {
  default: {
    tools: {
      readCode: ({ services }) => defineTool(/* call services.inbox */),
    },
  },
}
```

`createAgent` now takes `CreateAgentOptions` rather than `AgentConfig`. See [Project tools](https://e2e.com/docs/tools#use-a-service-from-a-tool).
