---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Product Catalog
target: ios-simulator
kind: act
actions: 4
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: c246ee37df3ddc905942701e81fa9ea78b2bfd95cb0b0843b8059d46ccf7621e
call: cf115a17dbd814b3c81db837b4e65a7ae14c441a37211d13e9bd3257f118873f
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 2186f822fb422aab8a865d554cd1dc8d0fde5f4a359f9badb9227ebe4103a44f
summary: "Opened Trail Mix 500 g, increased quantity to 2, added it to the cart, and opened the cart. The cart shows 2 × Trail Mix 500 g and “Order ready: 2 × Trail Mix 500 g.”"
---

```js
await screen.getByTestId('product-trail-mix-500').tap();
await screen.getByTestId('quantity-increase').tap();
await screen.getByTestId('add-to-cart').tap();
await screen.getByTestId('open-cart').tap();
await expect(screen.getByLabel('2 × Trail Mix 500 g')).toBeVisible();
await expect(screen.getByTestId('success-message')).toHaveText('Order ready: 2 × Trail Mix 500 g');
```
