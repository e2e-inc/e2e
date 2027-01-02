---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes stale-dom
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 18915f0b2cae61cbd85f30c7eb025ced79166d8ac809e2c59fc64976d4a24e65
call: e2908eb50440dad544b019317679aca60b09048ab4916f7db8fac4eadbffecf7
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: ecb5d63675fa643d848fd1526da26636e0f82a46e18702ce510445b35ee918b3
summary: "Clicked Tap me three times; the page shows Progress: 3 / 3 and “Target clicked 3 times.”"
---

```js
await screen.getByTestId('target-button').tap();
await screen.getByTestId('target-button').tap();
await screen.getByTestId('target-button').tap();
await expect(screen.getByTestId('progress')).toHaveText('Progress: 3 / 3');
await expect(screen.getByTestId('success-message')).toHaveText('Target clicked 3 times');
```
