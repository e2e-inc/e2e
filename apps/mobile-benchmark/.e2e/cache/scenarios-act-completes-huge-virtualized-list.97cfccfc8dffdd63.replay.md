---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Huge Virtualized List
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 97cfccfc8dffdd63abf08d5a28c9e5630cff7f0669769eb6bcedb4bde2638c36
call: 64b3f1972e8c405785329ba5cbeb861ed2e2592f27a59b7aa3516e360ae694e3
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 61b52a48b53c7f72e7ed1c7dfc2339e55ece66126846bff4f8505252626c0375
summary: Scrolled the virtualized list to Row 0512 and tapped it. The screen confirms “Found Row 0512.”
---

```js
await screen.scrollUntilVisible(screen.getByTestId('row-512'), { timeout: 150000 });
await screen.getByTestId('row-512').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Found Row 0512');
```
