---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes hover-menu
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: f20f8d28248dad3ede0d7d473086aae62e32067ed8b0bcf627993a99544f4b19
call: bcbd2707a8b825da00904c8c169906cf24ed05eb6787ed5c15d0b7a81511595b
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 4031b1dff61c38611b63d46b7abc6393d2a482c24671987dacbb696c03d4d37a
summary: Hovered Account, then Billing, selected Redeem voucher, and verified the page shows “Voucher redeemed.”
---

```js
const account = screen.getByText('Account');
await expect(account).toBeVisible();
await account.hover();
const billing = screen.getByText('Billing ›');
await expect(billing).toBeVisible();
await billing.hover();
const redeem = screen.getByText('Redeem voucher');
await expect(redeem).toBeVisible();
await redeem.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Voucher redeemed');
```
