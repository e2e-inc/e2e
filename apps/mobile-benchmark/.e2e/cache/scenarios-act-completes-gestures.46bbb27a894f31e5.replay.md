---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Gestures
target: android-emulator
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 46bbb27a894f31e53806152b2e1f3e5a5b1c0588d920d08d1a35e25fe7232ffe
call: e26be0f6d285d5a16d443fda854127ecdd68f81c69fc5a092bfcf3b1e401877d
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 138e45ff8cec60129589192a9e1012a91174edfab2feddfb84e54e43f4edae39
summary: Long-pressed the first target, swiped the card left, and double-tapped the last target. The screen confirms “All gestures completed.”
---

```js
{
  const target = screen.getByTestId('long-press-target');
  await expect(target).toBeVisible();
  await target.longPress();
}
{
  const target = screen.getByTestId('swipe-target');
  await expect(target).toBeVisible();
  await screen.swipe({ direction: 'left' });
}
await screen.swipe({ from: { x: '50%', y: '60%' }, to: { x: '10%', y: '60%' } });
const target = screen.getByTestId('double-tap-target');
await expect(target).toBeVisible();
await target.doubleTap();
await expect(screen.getByTestId('success-message')).toHaveText('All gestures completed');
```
