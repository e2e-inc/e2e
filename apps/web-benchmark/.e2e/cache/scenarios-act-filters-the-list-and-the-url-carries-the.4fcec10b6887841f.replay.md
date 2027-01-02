---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act filters the list and the URL carries the filter
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 4fcec10b6887841fbee564cab923667d8c130831dbe2c3e0e066f9f5c8094803
call: 960126b7931d58f11e9faa0af7562b690aeaf993dfb3e36bb5308cdb0b829fae
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 4a617d2b7eca98466598dc1c1a9e74f500448f414fa686490c70fcf7e62edb00
summary: Entered “mug”; the list now shows only “Titanium Mug,” and the page URL is /e/filter-deep-link?q=mug.
---

```js
await screen.getByTestId('filter-input').fill('mug');
await expect(screen.getByTestId('filter-input')).toHaveValue('mug');
await expect(screen.getByRole('listitem')).toHaveText('Titanium Mug');
```
