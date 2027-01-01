---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Permission Prompt
target: ios-simulator
kind: act
actions: 2
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: bf2f96d8e2b26c083615736ddbe9a7ccede2ba93b862a86bcabcb4baa9ac90e4
call: 7e2c510f5086abf020c2e2a59cc84325a446f2d2e6dbf48f8529fb861958eae3
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
alerts: f262230ba7bfa37c
checksum: 9715b5bb6687e343e04a48df8dab4e18f8e2f2533c37382756e973b0f52cbd55
summary: Requested microphone access and allowed it in the system dialog. The app now displays “Microphone enabled.”
---

```js
await screen.getByTestId('request-permission').tap();
await screen.getByRole('button', 'Allow').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Microphone enabled');
```
