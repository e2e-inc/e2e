---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Debounced Search
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 5b1c59d0b9ba0c12383c9162457094b72e6d03f5ab5f11c919d425d3ec720b7d
call: aa276018c612c9628bfd3fc5afe0d9e333fed332901b76a387ef7f0cfdc0d387
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 11f42132e8b6c1c47e8adcc98e5c796b42b5697ffeae83fd4c5abc056783a85f
summary: Searched for Benchmark Target, waited for the debounced result to load, and selected the exact result once. The screen confirms “Selected Benchmark Target.”
---

```js
await screen.getByTestId('search-input').fill('Benchmark Target');
await screen.getByTestId('result-Benchmark Target').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Selected Benchmark Target');
```
