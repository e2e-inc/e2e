---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes shadow-dom-form
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: f15b08812c3514f12f2c8d985f59a6da85f5281083fd161c072149b19d8401b8
call: e8f0bafff59a2d528df2decbb8284d3b3caa1cd5574a0d7bf31b21c2f1035868
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: cadb92e635171414ccb4fcd32b356777be0882409c8fdaec9d71d8c367483190
summary: Entered the instructed access code and submitted the nested-shadow form. The page confirmed access with “Access granted.”
---

```js
const field = screen.getByRole('textbox', 'Access code');
const submit = screen.getByRole('button', 'Submit');
await expect(field).toBeVisible();
await expect(submit).toBeEnabled();
await field.fill('SHADOW-42');
await submit.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Access granted');
```
