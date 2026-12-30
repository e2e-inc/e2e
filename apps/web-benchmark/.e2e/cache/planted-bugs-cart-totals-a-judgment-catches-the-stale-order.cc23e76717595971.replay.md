---
format: replay-1
test: "tests-agent/planted-bugs.e2e.ts::cart totals: a judgment catches the stale order summary"
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: cc23e767175959717b5158b938d44896b3dbf3de1a1b287a874973d28ae681df
call: 104305061a1881761c825b95ad30dcb3e658a8a9ac73b2519bd51fb83914098e
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: b16b2f6cf13357d2f8b72b4881cf1ecae1fa5a1603ebf360ee4a541dbc21a10a
summary: Increased the first cart item, Organic Cotton Tee, from quantity 1 to 3 by tapping its plus control twice; the quantity and line total updated to 3 and $60.00.
---

```js
const plus = screen.getByTestId('increase-tee');
await expect(plus).toBeVisible();
await plus.tap();
await plus.tap();
const quantity = screen.getByTestId('quantity-tee');
await expect(quantity).toHaveText('3');
```
