---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::back returns from the details view to the inventory
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 2c512c4338923025d83476ad4f803a534c574dd6fab32df8970ea21958cc7260
call: e34ac6f4a0600373fc719820dedcf667293efab7ec2dbf83ae954414091435e7
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 070f1363fe589f4f08b1decafbfd3f8bc86641e4aed4f2dd0cac6c25d79b9d00
summary: Opened the details view, then used browser history to return to the inventory. The Navigation state now reads “back on the inventory.”
---

```js
await screen.getByRole('button', 'Open details').tap();
await screen.back();
await expect(screen.getByRole('status', 'Navigation state')).toHaveText('back on the inventory');
```
