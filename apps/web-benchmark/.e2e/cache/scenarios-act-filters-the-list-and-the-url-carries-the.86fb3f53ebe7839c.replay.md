---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act filters the list and the URL carries the filter
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 86fb3f53ebe7839c6efff602baaf38078b565d67ff07ded7e665781acaeef989
call: 960126b7931d58f11e9faa0af7562b690aeaf993dfb3e36bb5308cdb0b829fae
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 4c6a7b3e004f76f091a2bc854a4aa10149c0f1fd5703180115aa4e226a5ee3e0
summary: Filtered the product list to the single matching Titanium Mug item; the URL now includes ?q=mug.
---

```js
const input = screen.getByRole('textbox', 'Filter products');
await expect(input).toBeVisible();
await input.fill('mug');
const list = screen.getByTestId('product-list');
await expect(list).toContainText('Titanium Mug');
await expect(await screen.url()).toContain('?q=mug');
```
