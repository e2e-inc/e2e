---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Permission Prompt
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: c2c11a20e5e76322b73d125d9c923811692e706b792843faefbd28dad19fd6f3
call: b200a432e18efa6a76a387f4711b036f8305a9e0bc2736434d601ce022531d61
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: c3e27d08b15869b7a6e9337c53a64efc967b57af85d0553095a653baaa0b21ad
summary: Requested microphone access and allowed it in the system dialog. The app confirms “Microphone enabled.”
---

```js
const enable = screen.getByRole('group', 'Enable microphone');
await expect(enable).toBeVisible();
await enable.tap();
const allow = screen.getByRole('button', 'While using the app');
await expect(allow).toBeVisible();
await allow.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Microphone enabled');
```
