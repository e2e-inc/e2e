---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::back returns from the details view to the inventory
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: bb31f3a9e7014ff3487ac8c9d0f8be9ed0ed55e58ea93f47edd050f3611dd9e3
call: e34ac6f4a0600373fc719820dedcf667293efab7ec2dbf83ae954414091435e7
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: f530429d32907cd9d3864decf706e120ecda7298526341dc52f1d82b0d9a09e0
summary: Opened the details view, returned with browser history, and verified the inventory is shown with the navigation state “back on the inventory”.
---

```js
await expect(screen.getByRole('button', 'Open details')).toBeVisible();
await screen.getByRole('button', 'Open details').tap();
await screen.back();
await expect(screen.getByRole('status', 'Navigation state')).toHaveText('back on the inventory');
await expect(screen.getByRole('region', 'Toggles')).toBeVisible();
```
