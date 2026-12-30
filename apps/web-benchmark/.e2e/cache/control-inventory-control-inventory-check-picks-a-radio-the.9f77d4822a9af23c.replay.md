---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::check picks a radio the pick replaces with its summary
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 9f77d4822a9af23c2ec88bc79462ffc5640962277e511097e69003f58630e75c
call: e95e8f2c4a1ddfaa5bb38ca548e50caa9de9b610827c4b58f37e3f8af2324a5c
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: fbe08fe910ff4debc6034bcc3331f7e5de775d1acb8bb8b52bb6658d51591fee
summary: Picked Express delivery; the delivery state reads Express and the Express delivery selected summary is visible.
---

```js
const express = screen.getByRole('radio', 'Express');
await expect(express).toBeVisible();
await express.check();
await expect(screen.getByRole('status', 'Delivery state')).toHaveText('Express');
await expect(screen.getByText('Express delivery selected')).toBeVisible();
```
