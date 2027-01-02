---
format: replay-1
test: tests-agent/unique-cache.e2e.ts::act adds an address with a run-unique label
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: a99e3a10572415b24b712cc11146e63b2b6cd86c97c72ffe135741d3439a15d6
call: 7eaa4cc091a7efa5be1ed61de5a80479259805d76a301c9629b80670af080174
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: ee21a50a6dcdbfb38b4c0747ed9b3278f821c640618e1c320088b79b626cd292
summary: step passed
---

```js
await screen.getByTestId('label-input').fill(params.label);
await screen.getByTestId('line-input').fill('7 Pine Way, Bend');
await screen.getByTestId('add-button').tap();
await expect(screen.getByText(`${params.label} 7 Pine Way, Bend`)).toBeVisible();
await expect(screen.getByText(params.label)).toBeVisible();
await expect(screen.getByTestId('toast')).toHaveText('Address saved');
```
