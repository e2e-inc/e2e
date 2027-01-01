---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Debounced Search
target: ios-simulator
kind: act
actions: 3
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 21b9f992294d29f9207c554f85a9b3f3d5f7b03e4498acf23015cabdefad69b7
call: 7e7fa43f6d7f8c9eb32906c887888c4e7deba8ad878a46eec0d030b3320483d0
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 486b900c46e7cfa1b131763d0b28f9f6e795ae02651b85823747a9255b69941f
summary: Searched for Benchmark Target, waited for the result to load, and selected it once. The screen confirms “Selected Benchmark Target.”
---

```js
await screen.getByTestId('search-input').fill('Benchmark Target');
await screen.getByTestId('result-Benchmark Target').tap();
await screen.getByTestId('result-Benchmark Target').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Selected Benchmark Target');
```
