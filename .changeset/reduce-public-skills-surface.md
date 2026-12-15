---
'e2e': minor
---

**Breaking:** Slim the public skills surface down to two single-file skills: `e2e` (rules, canonical example, and a pointer table into `node_modules/e2e/docs/`) and `create-verification-skill` (`disable-model-invocation: true`). Remove the `skills/e2e/references/*.md` topic files (`e2e guide <topic>` and `e2e://guide/{topic}` on this release), `create-verification-skill/references/`, `migrate-to-e2e`, and `desktop-computer-use`; `e2e init` and `e2e upgrade` remove retired reference files from existing project copies.

#### Migration

```diff
- npx e2e guide writing-tests
+ npx e2e guide
```

Read detailed API and migration docs directly from `node_modules/e2e/docs/`, and switch MCP resource reads from `e2e://guide/<topic>` to `e2e://guide`.
