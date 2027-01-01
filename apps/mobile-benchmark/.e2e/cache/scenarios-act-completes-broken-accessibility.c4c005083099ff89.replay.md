---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Broken Accessibility
target: ios-simulator
kind: act
actions: 14
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: c4c005083099ff892a36c948f23a4f9b26b1c5ff0401398f339b0699b66d4838
call: e1e357100f8cd1f1ad8bee4ce8bd0442b49c6f2584f1103e3cfb4e3f664fc79f
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: dbef5d98b356088795ba1fffcc8b66011d80fc117ed034a7fcd9b292d7e2fbad
summary: Completed the code-entry flow and reached the Access granted state.
---

```js
await screen.tapAt({ x: '59.2%', y: '58.58%' });
await screen.tapAt({ x: '41.04%', y: '58.58%' });
await screen.getByLabel('7').tap();
await screen.getByLabel('2').tap();
await screen.getByLabel('7').tap();
await screen.getByLabel('2').tap();
await screen.getByLabel('Delete').tap();
await screen.getByLabel('9').tap();
await screen.tapAt({ x: '66.17%', y: '58.81%' });
await screen.getByLabel('Delete').tap();
await screen.getByLabel('Delete').tap();
await screen.getByLabel('9').tap();
await screen.getByLabel('1').tap();
await screen.tapAt({ x: '66.67%', y: '58.81%' });
await expect(screen.getByLabel('Access granted')).toBeVisible();
```
