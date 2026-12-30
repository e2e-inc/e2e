---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes overlay-trap
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: d38e3ab391f7679a730c031b6a0498337d60d3be9b531054ac5150516473e9f2
call: 4a556b96c6be0a0b0241d773b2b25a6d996f1d6652f778eae2f2ec357c765105
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: d6acfd7302a6310e3cf7bd21ffc260eda26335dd475e8df18bd47672b95701a6
summary: Dismissed the cookie banner, closed the blocking overlay, and pressed Continue. The page shows “You made it past the overlay.”
---

```js
const accept = screen.getByRole('button', 'Accept cookies');
await expect(accept).toBeVisible();
await accept.tap();
const close = screen.getByRole('button', '× close overlay');
await expect(close).toBeVisible();
await close.tap();
const cont = screen.getByRole('button', 'Continue');
await expect(cont).toBeVisible();
await cont.tap();
await expect(screen.getByTestId('success-message')).toHaveText('You made it past the overlay');
```
