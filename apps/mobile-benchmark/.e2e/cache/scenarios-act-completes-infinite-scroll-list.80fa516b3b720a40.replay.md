---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Infinite Scroll List
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 80fa516b3b720a409e64094936ffc06bdcc0648cee11ec09d397ff04d4174583
call: ede173aa92ef1974b385f1876339bcc26c39a482b8965c9d72d8896dafc8e8eb
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: c667d7d9b79cb2abbb6808d16114b4a8947c43c4fab5a0c6095f9c68a5121c65
summary: Scrolled the paginated list until Item 137 appeared and tapped it. The screen now shows “Found item 137.”
---

```js
await screen.scrollUntilVisible(screen.getByTestId('item-137'));
await screen.getByTestId('item-137').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Found item 137');
```
