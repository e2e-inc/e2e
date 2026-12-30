---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes sticky-chrome
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 37d9cfc4bf1612f795e8f4f317c00ba409b463d8b30d123cf4fc845b26345d8a
call: 53ce167303f88635fd743789501034d80a8bd7dfba9d1a08385892bae6a98a24
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 3d36e572a70b474a670a1d4fb857245d3d07e2d079a7c282d3039504b3248fe8
summary: Scrolled to the Accept terms button, confirmed it was clear above the sticky footer, and accepted the terms. The page displays “Terms accepted.”
---

```js
{
  const accept = screen.getByRole('button', 'Accept terms');
  await screen.scrollUntilVisible(accept);
}
const accept = screen.getByRole('button', 'Accept terms');
await expect(accept).toBeVisible();
await accept.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Terms accepted');
```
