---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::check sets the checkbox and the radio
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: fa935b7e074a142c67b8eae7a132362e1eec7a01c3e2a167a0a4fa4b463999a1
call: e84a699df998a56fb29158caa4ac4973b1ae0b7d3f122ed47219397264ebb691
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 7674a69697f1e6431ed6cfd5d542aefeb36df7661443edacaeccc78ebbf67a70
summary: Agreed to the terms and selected Medium. The toggles state now reads “terms agreed, size Medium.”
---

```js
await screen.getByRole('checkbox', 'Agree to terms').check();
await screen.getByRole('radio', 'Medium').check();
await expect(screen.getByRole('status', 'Toggles state')).toHaveText('terms agreed, size Medium');
await expect(screen.getByRole('checkbox')).toBeChecked();
await expect(screen.getByRole('radio', 'Medium')).toBeChecked();
```
