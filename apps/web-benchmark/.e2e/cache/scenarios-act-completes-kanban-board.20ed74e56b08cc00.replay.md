---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes kanban-board
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 20ed74e56b08cc0027e7262d3ad2754aad4ee7e35bb20447203dde744af3abb6
call: 819486c1b11411f6510d027fa4d0313a24428c3741bf6a8e8a56613b8befcba7
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 03a368feebdbe9c50cce83d6d1dbe61af9b512c24b2e696f75a2b9a4a14577b8
summary: Moved Fix payment bug to Done and Refactor onboarding to In Progress, then submitted the board. The page displayed “Board matches the goal.”
---

```js
const fix = screen.getByTestId('card-fix-payment-bug');
const refactor = screen.getByTestId('card-refactor-onboarding');
const done = screen.getByTestId('column-done');
const inProgress = screen.getByTestId('column-in-progress');
await expect(fix).toBeVisible();
await expect(refactor).toBeVisible();
await expect(done).toBeVisible();
await expect(inProgress).toBeVisible();
await fix.dragTo(done);
await refactor.dragTo(inProgress);
const submit = screen.getByTestId('submit-board');
await expect(submit).toBeVisible();
await submit.tap();
const success = screen.getByTestId('success-message');
await expect(success).toBeVisible();
await expect(success).toHaveText('Board matches the goal');
```
