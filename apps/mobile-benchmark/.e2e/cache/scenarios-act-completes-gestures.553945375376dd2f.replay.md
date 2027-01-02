---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Gestures
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 553945375376dd2fa4df5ba5540a71ce990669b8274fecb32b6fe96ae635fe52
call: e26be0f6d285d5a16d443fda854127ecdd68f81c69fc5a092bfcf3b1e401877d
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 90c21b2ead0b9d3be3f001e3ea9541c0f09c57548624e102e0f3b64be90911f4
summary: Long-pressed the first target, swiped the card left, and double-tapped the final target. The screen confirms “All gestures completed.”
---

```js
await screen.getByTestId('long-press-target').longPress();
await screen.swipe({ from: { x: '50.61%', y: '59.85%' }, to: { x: '8.76%', y: '59.85%' } });
await screen.getByTestId('double-tap-target').doubleTap();
await expect(screen.getByTestId('success-message')).toHaveText('All gestures completed');
```
