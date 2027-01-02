---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes overlay-trap
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: cebb1fe267dc0d116f0dda5eeda9699575cde29d7d81863dc4f9261459ef1c8f
call: 4a556b96c6be0a0b0241d773b2b25a6d996f1d6652f778eae2f2ec357c765105
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 990efef59ca1cfed50fe89a71185d5185924cec7e66a23f9d979d8981c7118c9
summary: Accepted the cookie banner, closed the blocking overlay, and pressed Continue. The page shows “You made it past the overlay.”
---

```js
await screen.getByTestId('accept-cookies-button').tap();
await screen.getByRole('button', '× close overlay').tap();
await screen.getByTestId('continue-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('You made it past the overlay');
```
