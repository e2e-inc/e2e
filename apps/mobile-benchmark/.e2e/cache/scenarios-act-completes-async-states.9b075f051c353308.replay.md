---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Async States
target: ios-simulator
kind: act
actions: 2
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 9b075f051c353308d6f726dee1329192131ef92bd08b7419e69902d6c93b73e6
call: f1f546f2fd2f5566adf5cc1fadeb78e4190d97de577c9081b39c5861507f4214
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 2206ce284f9bd24cd26c46805ef9c20f80f6f75de5b4c84d7bc5b6053b9e8287
summary: Waited for the screen to load, pulled down on the reward area to refresh it, then claimed the reward. The screen now shows “Reward claimed.”
---

```js
await expect(screen.getByTestId('reward-scroll')).toBeVisible();
await screen.swipe({ from: { x: '49.5%', y: '36.5%' }, to: { x: '49.5%', y: '84.67%' } });
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Reward claimed');
```
