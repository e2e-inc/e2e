---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::a long press and a double click are chosen over a plain tap
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: e68c914e08386e86157e2b381c5618d2e989478aaf3b8f547214c6f61e5e7077
call: 7ad1b0bc0b6ebbb4a5a2a86d3a115a3cf6aa93cc6d2feb87260c647eedf1243d
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: a414a3450c6eff2a63e3d7f09966c5c45c1c316eb63299f72a29ee95114f8003
summary: Long-pressed Hold me; its state reads “long-pressed.” Double-clicked Double-click me; its state reads “double-clicked.”
---

```js
const hold = screen.getByRole('button', 'Hold me');
await expect(hold).toBeVisible();
await hold.longPress();
const dbl = screen.getByRole('button', 'Double-click me');
await expect(dbl).toBeVisible();
await dbl.doubleTap();
await expect(screen.getByRole('status', 'Hold state')).toHaveText('long-pressed');
await expect(screen.getByRole('status', 'Double-click state')).toHaveText('double-clicked');
```
