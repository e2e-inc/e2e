---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Gestures
target: ios-simulator
kind: act
actions: 3
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 9928f014b6e4146d4b614ae4917074d5554e343aacdea5cc42d02a50a823acf6
call: c5b3ef0d84cede92c5f76fff90a925cbe2cc127f82c0610c7674312c3bcdeddf
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: d27723e04b83fa24cc111489b32992fe18ab81d4cb515b66af1e1ae459c45f02
summary: Long-pressed the first target, swiped the card left, and double-tapped the last target. The app now shows “All gestures completed.”
---

```js
await screen.getByTestId('long-press-target').longPress();
await screen.swipe({ from: { x: '50.5%', y: '60.41%' }, to: { x: '15.17%', y: '60.41%' } });
await screen.getByTestId('double-tap-target').doubleTap();
await expect(screen.getByLabel('All gestures completed')).toBeVisible();
```
