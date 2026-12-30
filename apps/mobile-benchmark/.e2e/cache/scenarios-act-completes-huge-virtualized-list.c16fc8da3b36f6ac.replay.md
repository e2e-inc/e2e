---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Huge Virtualized List
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: c16fc8da3b36f6acaa3d74a9251d4809c7fa19811335b8b5a31387333f17048a
call: 64b3f1972e8c405785329ba5cbeb861ed2e2592f27a59b7aa3516e360ae694e3
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: b6dc8b36aaaccf2229b6b0439da5828c4a725e0ffc39c6d5d94e5dea57ae4ac2
summary: Scrolled the virtualized list to Row 0512, tapped it, and verified the app displayed “Found Row 0512.”
---

```js
{
  const target = screen.getByText('Row 0512');
  await screen.scrollUntilVisible(target, { timeout: 120000 });
  await expect(target).toBeVisible();
}
const target = screen.getByText('Row 0512');
await expect(target).toBeVisible();
await target.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Found Row 0512');
```
