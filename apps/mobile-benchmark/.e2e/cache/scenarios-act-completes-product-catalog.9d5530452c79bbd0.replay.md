---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Product Catalog
target: android-emulator
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 9d5530452c79bbd0c1e9055906795f0078197b2623bd8ad6aef7d17eab93d467
call: 719dfed21777ce5b32b2e1bc89274f6a0ebf0883cdda7b759fcb1eb0daf7e0a0
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 50f16a729ef3f1b8333f3567da2263493a0dcb24576de91a180e75883b8389f5
summary: Opened the exact Trail Mix 500 g product, set quantity to 2, added it to the cart, and opened the cart. The cart confirms “2 × Trail Mix 500 g.”
---

```js
const p = screen.getByTestId('product-trail-mix-500');
await expect(p).toBeVisible();
await p.tap();
const q = screen.getByTestId('quantity-value');
const plus = screen.getByTestId('quantity-increase');
await expect(q).toHaveText('1');
await expect(plus).toBeVisible();
await plus.tap();
const add = screen.getByTestId('add-to-cart');
await expect(screen.getByTestId('quantity-value')).toHaveText('2');
await add.tap();
const cart = screen.getByTestId('open-cart');
await expect(cart).toHaveText('Cart (2)');
await cart.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order ready: 2 × Trail Mix 500 g');
await expect(screen.getByText('2 × Trail Mix 500 g')).toBeVisible();
```
