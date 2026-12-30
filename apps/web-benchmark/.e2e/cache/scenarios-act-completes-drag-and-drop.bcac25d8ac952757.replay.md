---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes drag-and-drop
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: bcac25d8ac9527573ab4bd9b0d91919ea715a935a86ef412d76e0a742d56ea93
call: d26371adb1b561f12dc8e67fc88c8bdee8ec71c5adbdff7637af256c8f133f4b
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: bc0e16ed893cb4e64273cefc269aebe3249633a446a23fcee5cf9babe7a1b4b3
summary: Dragged Banana into the dropzone, then Cherry; the page shows “Items dropped in the right order.”
---

```js
{
  const banana = screen.getByTestId('drag-banana');
  const dropzone = screen.getByTestId('dropzone');
  await expect(banana).toBeVisible();
  await expect(dropzone).toBeVisible();
  await banana.dragTo(dropzone);
}
const cherry = screen.getByTestId('drag-cherry');
const dropzone = screen.getByTestId('dropzone');
await expect(cherry).toBeVisible();
await expect(dropzone).toBeVisible();
await cherry.dragTo(dropzone);
await expect(screen.getByTestId('success-message')).toHaveText('Items dropped in the right order');
```
