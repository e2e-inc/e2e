---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes promo-storefront
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: b0bc9a287dca9826ba345cb69c1f41eae9ce40ca9a067beb425fdbd14316d950
call: ebd9078b3faa3f717201291222e4d10aeb441119d8b1f4e7196e6488a9f5e37b
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 56ac2f7d32a737999614143d2d4e0f64ec687fc85cbef9d0d0239cf539e047f3
summary: Accepted the cookie banner, bought Wireless Headphones, and the page displays “Order confirmed.”
---

```js
await screen.getByTestId('accept-cookies').tap();
await screen.getByTestId('buy-headphones').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order confirmed');
await expect(screen.getByTestId('deal-headphones')).toContainText('Wireless Headphones $80.00 $40.00 50% OFF Order confirmed');
```
