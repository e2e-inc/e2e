---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes virtualized-table
target: web
kind: act
actions: 12
provider: gateway
model: openai/gpt-6-luna-fast
key: c0f9da61ea7ec91824b57db2e3becf1a251253d340c58fe0f4f708f204c74426
call: 92a783d28010c3d5c63ef8c2e6c28697bb71d35bebdc3bf0c09e236c5b13f2b7
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 2d0c8b46b50f87489298f30fcd48f6256cdb0ebf8b7b3a14312449874669e570
summary: Scrolled the virtualized table until row 4322 (Golden Row) rendered, claimed it, and verified the “Golden Row claimed” confirmation.
---

```js
await screen.getByTestId('table-viewport').scrollIntoView();
await screen.mouse.wheel(0, 900);
await screen.swipe({ from: { x: '50%', y: '80%' }, to: { x: '50%', y: '25%' } });
await screen.mouse.move(400, 200);
await screen.mouse.wheel(0, 1200);
await screen.mouse.move(400, 200);
await screen.mouse.wheel(0, 120000);
await screen.mouse.move(400, 200);
await screen.mouse.wheel(0, 35000);
await screen.mouse.move(400, 200);
await screen.mouse.wheel(0, -450);
await expect(screen.getByTestId('claim-button')).toBeVisible();
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Golden Row claimed');
```
