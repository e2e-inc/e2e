---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Async States
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 9d15dc0e652362c90b5f7608c9bb0a37161f1e7934bf975705026bd4043b0e2c
call: 0d266e6ec6462e7f9eb1c5d61f0e33cc011310c7d4548813599a7f9d88ea3bed
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: edc43ab01d256a032c92be2332b9d914838e430519f92a38168cfea2db529861
summary: Waited for the Async States screen to load, refreshed the reward area, and claimed the reward. The screen now shows “Reward claimed.”
---

```js
await screen.getByTestId('reward-scroll').swipe({ direction: 'up' });
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Reward claimed');
```
