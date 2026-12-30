---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes promo-storefront
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 7eaf361ca1337f5884cd38e999192130a28f18dc423a73a02fb04b9910abcf1c
call: ebd9078b3faa3f717201291222e4d10aeb441119d8b1f4e7196e6488a9f5e37b
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 6973e2f892f052803f7bf41072693a3e2dd94beac78d2b1a03471d1626b71924
summary: Accepted the cookie banner, purchased the Wireless Headphones, and verified the page shows “Order confirmed.”
---

```js
const accept = screen.getByTestId('accept-cookies');
await expect(accept).toBeVisible();
await accept.tap();
const buy = screen.getByTestId('buy-headphones');
await expect(buy).toBeVisible();
await buy.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order confirmed');
```
