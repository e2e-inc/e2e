---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes hover-menu
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 7253caad94d2bc469ff5e1ddc374cb75e65873e9dfaf04d6e79527c7baa9a12f
call: bcbd2707a8b825da00904c8c169906cf24ed05eb6787ed5c15d0b7a81511595b
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 6b7f3cdbfd1992529e2bb92b0d7de0d6ca64ead9aea75b841588cbb247a90d34
summary: Hovered Account, then Billing, and selected Redeem voucher. The page confirms “Voucher redeemed.”
---

```js
await screen.getByTestId('menu-account').hover();
await screen.getByText('Billing ›').hover();
await screen.getByText('Redeem voucher').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Voucher redeemed');
```
