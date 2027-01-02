---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Infinite Scroll List
target: ios-simulator
kind: act
actions: 2
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 2cd8fa9ed77b46a4715d4716598b83b049c5c0670f8a6fa19246cb3e89b585f9
call: 641ddc294c459f1342b3d985fee0a5d63b4868bb9dc3228d2a66b30aed6bf39a
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: ac7b0ca860a5f82a25f5f2749d1ee8c434e97bb07629e1586650cd90df9cfc76
summary: Scrolled the paginated list to Item 137 and tapped it; the screen shows “Found item 137.”
---

```js
await screen.scrollUntilVisible(screen.getByTestId('item-137'), { timeout: 120000 });
await screen.getByTestId('item-137').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Found item 137');
```
