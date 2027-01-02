---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Flattened Registration Form
target: ios-simulator
kind: act
actions: 11
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 8ea5b118401781f80f2761cead324d4d05cf0312ac43085a234bec1d3eb444d5
call: e3f30b55c5b137a7a7dd3a4a438fd64c57ad98474edd1acb9e2c1245cc380f03
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 4f44b195ebaeb0a657288ba97ab8533007b6c99fdf3f476893168a2ad4a6a471
summary: Filled the registration form and completed sign-up; the screen now displays “Account created.”
---

```js
await screen.tapAt({ x: '39.3%', y: '25.97%' });
await screen.keyboard.type('Ada');
await screen.tapAt({ x: '36.82%', y: '35.47%' });
await screen.keyboard.type('Lovelace');
await screen.tapAt({ x: '39.3%', y: '45.42%' });
await screen.keyboard.type('ada@example.com');
await screen.tapAt({ x: '42.04%', y: '54.58%' });
await screen.keyboard.type('Lovelace1815');
await screen.keyboard.dismiss();
await screen.tapAt({ x: '48.51%', y: '86.96%' });
await screen.getByRole('button', 'Not Now').tap();
await expect(screen.getByLabel('Account created')).toBeVisible();
```
