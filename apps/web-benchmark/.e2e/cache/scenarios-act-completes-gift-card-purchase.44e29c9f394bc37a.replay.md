---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes gift-card-purchase
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 44e29c9f394bc37a2bf2c14e798755f76420922e0da1e417127fca9b6461b462
call: 0617992785bb0544bc51a6d3d6119908957a45bae8f02f4271ddd82207526e6f
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 2a849ae60d614de642b58dff29bae7a2fae1149e9bb8204d7894346752e00308
summary: Purchased a $25 gift card for friend@example.com. The page confirms the gift card was sent and is on its way.
---

```js
const amount = screen.getByTestId('amount-25');
await expect(amount).toBeVisible();
await amount.tap();
const recipient = screen.getByTestId('recipient-input');
await expect(recipient).toBeVisible();
await recipient.fill('friend@example.com');
const buy = screen.getByTestId('buy-button');
await expect(buy).toBeEnabled();
await buy.tap();
const success = screen.getByTestId('success-message');
await expect(success).toContainText('friend@example.com');
const details = screen.getByText(/gift card is on its way/i);
await expect(details).toBeVisible();
```
