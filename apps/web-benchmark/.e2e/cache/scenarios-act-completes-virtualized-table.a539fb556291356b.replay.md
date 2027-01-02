---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes virtualized-table
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: a539fb556291356bc73db23bbf457d550522c129ecb32cdeeeff92bf70640a94
call: 92a783d28010c3d5c63ef8c2e6c28697bb71d35bebdc3bf0c09e236c5b13f2b7
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: f033ae52537226f5de6cb408a9e6da76567fbc9dadf5b956081f425c15f2537f
summary: Scrolled the virtualized table until Row 4322 - Golden Row was rendered and clicked Claim. The page now shows “Golden Row claimed.”
---

```js
await screen.getByTestId('table-viewport').scrollUntilVisible(screen.getByText('Row 4322 \u2014 Golden Row'));
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Golden Row claimed');
```
