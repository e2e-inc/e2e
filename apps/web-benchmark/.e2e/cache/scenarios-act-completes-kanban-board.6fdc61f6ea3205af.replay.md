---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes kanban-board
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 6fdc61f6ea3205af5b276bd55e956dbf42a70d4ee664e36f1da390fbd0bbc273
call: 819486c1b11411f6510d027fa4d0313a24428c3741bf6a8e8a56613b8befcba7
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 2afe3c1ba3fbc001826921663cd007e10aeade876cd916c43e1f0fd1f78a180d
summary: "Moved Fix payment bug to Done and Refactor onboarding to In Progress, then submitted the board. The page confirms: “Board matches the goal.”"
---

```js
await screen.getByTestId('card-fix-payment-bug').dragTo(screen.getByTestId('column-done'));
await screen.getByTestId('card-refactor-onboarding').dragTo(screen.getByTestId('column-in-progress'));
await screen.getByTestId('submit-board').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Board matches the goal');
```
