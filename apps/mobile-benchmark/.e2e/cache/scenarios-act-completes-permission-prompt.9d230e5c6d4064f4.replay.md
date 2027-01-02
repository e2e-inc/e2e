---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Permission Prompt
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 9d230e5c6d4064f4e52b118ad162fabfde4a8b2e07dfe083dfb354689ef97543
call: b200a432e18efa6a76a387f4711b036f8305a9e0bc2736434d601ce022531d61
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 97a7f068bf2ad84ad59a7a41e18e57088160700fd372cc2ac638bf08ff5efbe1
summary: Requested microphone access and allowed it in the system dialog. The app now shows “Microphone enabled.”
---

```js
await screen.getByTestId('request-permission').tap();
await screen.getByTestId('com.android.permissioncontroller:id/permission_allow_foreground_only_button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Microphone enabled');
```
