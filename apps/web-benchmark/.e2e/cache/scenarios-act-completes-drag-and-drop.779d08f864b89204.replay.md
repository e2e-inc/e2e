---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes drag-and-drop
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 779d08f864b892046fadd889bb4a8c5d14c78e07b737c6ae66efed7c442e96f0
call: d26371adb1b561f12dc8e67fc88c8bdee8ec71c5adbdff7637af256c8f133f4b
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 35245f5aa4d34e0ab0bfcaffd16ad7f23f3e44a6a86cbc1957565fa16d9c3341
summary: "Dragged Banana into the dropzone, then Cherry. The page confirms: “Items dropped in the right order.”"
---

```js
await screen.getByTestId('drag-banana').dragTo(screen.getByTestId('dropzone'));
await screen.getByTestId('drag-cherry').dragTo(screen.getByTestId('dropzone'));
await expect(screen.getByTestId('success-message')).toHaveText('Items dropped in the right order');
```
