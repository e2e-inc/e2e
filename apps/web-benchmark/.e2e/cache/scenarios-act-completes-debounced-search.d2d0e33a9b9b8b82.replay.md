---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes debounced-search
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: d2d0e33a9b9b8b828958341f0ba1f87dbe934ea336952342117ddca976aac8db
call: 6794a91ea3fcb4aa6d02e9557101408adae3674322b07b81a7a170b68c32f40e
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: e3d203dabd96c198af1cbf82a1feb18268ef7fee83b556aa3f977451071f2915
summary: Searched for trail mix and selected Trail Mix 500 g; the page confirms it was added to the cart.
---

```js
await screen.getByTestId('search-input').fill('trail mix');
await screen.getByTestId('option-trail-mix-500-g').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Added Trail Mix 500 g to the cart');
```
