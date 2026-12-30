---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Modal Flow
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 79e28430768ddc0d78fb9274d0691603d8f154273dbd7954972e4f2f083a70c5
call: d6c809f9846af8a3d1580bf5f2154efcead49e5a3cb08678872348a95bd50f26
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: e0d662bd7bd29e695350066d8e9eada01b1a09dae411d2a698cf39c6effea72f
summary: Opened the modal, continued, and confirmed the alert. The screen shows “Flow completed.”
---

```js
const open = screen.getByLabel('Open modal');
await expect(open).toBeVisible();
await open.tap();
const cont = screen.getByLabel('Continue');
await expect(cont).toBeVisible();
await cont.tap();
const confirm = screen.getByRole('button', 'CONFIRM');
await expect(confirm).toBeVisible();
await confirm.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Flow completed');
```
