---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Error Recovery
target: ios-simulator
kind: act
actions: 3
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 024df2b264ea61af58fca0bc9ea6bd6aabec41d1b53757857ebf922ba4fa67e9
call: 0d44291a006adeb68eae62eec6b9e22ee9b523dbb28a62340574e857642a6a90
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: b7a0527037667289da802e7d07428f638d66c5dc8ff38233d4c8aaf405956036
summary: Retried the failed draft load, then deleted the draft and confirmed. The screen shows “Draft deleted.”
---

```js
await screen.getByTestId('retry-button').tap();
await screen.getByTestId('delete-draft').tap();
await screen.getByTestId('confirm-delete').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Draft deleted');
```
