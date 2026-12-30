---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Async States
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: e81cb9964727ae6aed9bbd6460b80466e4e29369b70423e6be55f43079d36856
call: 0d266e6ec6462e7f9eb1c5d61f0e33cc011310c7d4548813599a7f9d88ea3bed
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 791ec4c99d346d0c55e5f93c0b66b796e44eb1f9432c3b59b1e4c6d690f1c5b3
summary: Waited for the Async States screen to load, refreshed the reward area, and claimed the reward. The screen confirms “Reward claimed.”
---

```js
await expect(screen.getByTestId('initial-loading')).toBeHidden({ timeout: 60000 });
await screen.getByTestId('reward-scroll').scrollIntoView();
await screen.swipe({ direction: 'up' });
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('claim-button')).toBeHidden({ timeout: 60000 });
await expect(screen.getByTestId('success-message')).toHaveText('Reward claimed');
```
