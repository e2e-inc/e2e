---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::a long press and a double click are chosen over a plain tap
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 55fc9f990ad24a2387aab7fc0d88fcdc06cd11c4ec9bfcf009ca67a821a272b4
call: 7ad1b0bc0b6ebbb4a5a2a86d3a115a3cf6aa93cc6d2feb87260c647eedf1243d
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 97bea644ce4fcf368f62fd9d7637a8682e887659ec0d171bd21526cfe7621917
summary: Long-pressed Hold me and double-clicked Double-click me; the states now read long-pressed and double-clicked.
---

```js
await screen.getByRole('button', 'Hold me').longPress();
await screen.getByRole('button', 'Double-click me').doubleTap();
await expect(screen.getByRole('status', 'Hold state')).toHaveText('long-pressed');
await expect(screen.getByRole('status', 'Double-click state')).toHaveText('double-clicked');
```
