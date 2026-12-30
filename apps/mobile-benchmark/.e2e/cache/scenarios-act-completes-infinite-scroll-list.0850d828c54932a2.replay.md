---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Infinite Scroll List
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 0850d828c54932a2652d14a2c151c19a796d5609a510b4a3c60652160d652f3e
call: ede173aa92ef1974b385f1876339bcc26c39a482b8965c9d72d8896dafc8e8eb
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 1c00c2f89e3c6f063506f7e5363f55180d1c27861524c09a35a0f5033732c8a4
summary: Scrolled the paginated list until Item 137 appeared, tapped it, and verified the success message “Found item 137.”
---

```js
{
  const item = screen.getByTestId('item-137');
  await screen.scrollUntilVisible(item);
}
const item = screen.getByTestId('item-137');
await expect(item).toBeVisible();
await item.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Found item 137');
```
