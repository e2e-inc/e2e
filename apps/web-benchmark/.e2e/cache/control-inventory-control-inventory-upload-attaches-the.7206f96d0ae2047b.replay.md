---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::upload attaches the named project files
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 7206f96d0ae2047b3974a60e9dd114869a4f651e6b7be6392d24687eee33fc07
call: 601ed24612ab7d2d6f766c5c5490dd36662178736f5cac4b1d359981cded3621
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: d1f594c49319435a41844bb2b71725d87e377acd3a62a0568e6f1e43bc2dcbc7
summary: Attached both requested files. The Attachments state now shows “attachment.txt, second.txt”.
---

```js
await screen.getByRole('button', 'Attachments').setInputFiles(['fixtures/attachment.txt', 'fixtures/second.txt']);
await expect(screen.getByRole('status', 'Attachments state')).toHaveText('attachment.txt, second.txt');
```
