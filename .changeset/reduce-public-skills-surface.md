---
'e2e': minor
---

**Breaking:** Slim the public skills surface down to a single `e2e` `SKILL.md` that points into the bundled `node_modules/e2e/docs/`. Remove the `skills/e2e/references/*.md` topic files (`e2e guide <topic>` and `e2e://guide/{topic}` on this release) along with the `create-verification-skill`, `migrate-to-e2e`, and `desktop-computer-use` skills; `e2e init` and `e2e upgrade` remove retired reference files from existing project copies.

#### Migration

```diff
- npx e2e guide writing-tests
+ npx e2e guide
```

Read detailed API and migration docs directly from `node_modules/e2e/docs/`, and switch MCP resource reads from `e2e://guide/<topic>` to `e2e://guide`.
