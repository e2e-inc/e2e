---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::check picks a radio the pick replaces with its summary
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 6b7100a1bba27e3c805628d048731643f3c025bd3f63368900c9669a571d5386
call: e95e8f2c4a1ddfaa5bb38ca548e50caa9de9b610827c4b58f37e3f8af2324a5c
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 557ec22f88ba87781418eccb9748f736bd051a98a07adb6d77d04f27c4d38237
summary: Picked Express delivery; the delivery controls were replaced by the selected summary and a Change delivery button.
---

```js
await screen.getByRole('radio', 'Express').check();
await expect(screen.getByRole('status', 'Delivery state')).toHaveText('Express');
await expect(screen.getByText('Express delivery selected')).toBeVisible();
await expect(screen.getByRole('button', 'Change delivery')).toBeVisible();
```
