---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Product Catalog
target: android-emulator
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 90ca1dc9f7bbec698ec355b3442dbcb542138a37d9e20b017f2d9875a1e02908
call: 719dfed21777ce5b32b2e1bc89274f6a0ebf0883cdda7b759fcb1eb0daf7e0a0
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 2186f822fb422aab8a865d554cd1dc8d0fde5f4a359f9badb9227ebe4103a44f
summary: "Opened the exact Trail Mix 500 g product, set quantity to 2, added it to the cart, and opened the cart. The cart shows “2 × Trail Mix 500 g” and “Order ready: 2 × Trail Mix 500 g.”"
---

```js
await screen.getByTestId('product-trail-mix-500').tap();
await screen.getByTestId('quantity-increase').tap();
await screen.getByTestId('add-to-cart').tap();
await screen.getByTestId('open-cart').tap();
await expect(screen.getByLabel('2 × Trail Mix 500 g')).toBeVisible();
await expect(screen.getByTestId('success-message')).toHaveText('Order ready: 2 × Trail Mix 500 g');
```
