---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes debounced-search
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 241eaf4e41cb4e6430c66f2c00408c9ea1d710278090f9216a2e5df102202c47
call: 6794a91ea3fcb4aa6d02e9557101408adae3674322b07b81a7a170b68c32f40e
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: c64f4a9c446d30840d142ba6e531c3c38c98dd5df046a9f96386181d97d5afd2
summary: Searched for “trail mix,” selected exactly Trail Mix 500 g, and verified the confirmation that it was added to the cart.
---

```js
const search = screen.getByRole('combobox', 'Search snacks');
await expect(search).toBeVisible();
await search.fill('trail mix');
{
  const item = screen.getByText('Trail Mix 500 g');
  await expect(item).toBeVisible();
}
const item = screen.getByRole('option', 'Trail Mix 500 g');
await expect(item).toBeVisible();
await item.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Added Trail Mix 500 g to the cart');
```
