---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes gift-card-purchase
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: c64261acf92c21c2665c0fa4ec0f2554676d289e3c56b02622f2414406b9b576
call: 0617992785bb0544bc51a6d3d6119908957a45bae8f02f4271ddd82207526e6f
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 5ce29bae138c182948653554b216950564bf9dd0576b7e4ab5b7f02180695bae
summary: Purchased a $10.00 gift card for friend@example.com. The page confirms it was sent and is on its way.
---

```js
await screen.getByTestId('amount-10').tap();
await screen.getByTestId('recipient-input').fill('friend@example.com');
await screen.getByTestId('buy-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Gift card sent to friend@example.com');
await expect(screen.getByText('A $10.00 gift card is on its way.')).toBeVisible();
```
