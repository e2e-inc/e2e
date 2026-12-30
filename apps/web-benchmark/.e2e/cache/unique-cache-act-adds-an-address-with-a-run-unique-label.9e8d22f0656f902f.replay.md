---
format: replay-1
test: tests-agent/unique-cache.e2e.ts::act adds an address with a run-unique label
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 9e8d22f0656f902f6c23c93593a7c75da68e9cc8e7af4ce1c8c044c44ad7fa5a
call: 7eaa4cc091a7efa5be1ed61de5a80479259805d76a301c9629b80670af080174
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 6d52fa1904157a765a4aee7f6f9412d3801e0532fce5816cebed38ee7fdeed45
summary: step passed
---

```js
const label = screen.getByTestId('label-input');
const line = screen.getByTestId('line-input');
const add = screen.getByTestId('add-button');
await expect(label).toBeVisible();
await expect(line).toBeVisible();
await expect(add).toBeEnabled();
await label.fill(params.label);
await line.fill(params.line);
await add.tap();
await expect(screen.getByTestId('address-custom-2')).toContainText(params.label);
await expect(screen.getByTestId('address-custom-2')).toContainText(params.line);
```
