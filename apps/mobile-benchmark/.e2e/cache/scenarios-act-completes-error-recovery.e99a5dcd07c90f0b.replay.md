---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Error Recovery
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: e99a5dcd07c90f0be8f63546d4ef42726f08c4a356fddf4f2a975e6889f768f6
call: 6f5042605d2565efc010ebf91850a2105c093a6a3df9fc42122222c6ab4352fa
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: d5b5a66c36a208be98c8db5ea7db711a51222ad4fe273f6d4336edd090e44de5
summary: Retried the failed draft load, then deleted the loaded draft and confirmed the deletion. The app displayed “Draft deleted.”
---

```js
await expect(screen.getByText('Loading drafts…')).toBeHidden({ timeout: 60000 });
const retry = screen.getByRole('group', 'Retry');
await expect(retry).toBeVisible();
await retry.tap();
await expect(screen.getByText('Loading drafts…')).toBeHidden({ timeout: 60000 });
const del = screen.getByRole('group', 'Delete draft');
await expect(del).toBeVisible();
await del.tap();
const confirmDelete = screen.getByRole('group', 'Delete');
await expect(confirmDelete).toBeVisible();
await confirmDelete.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Draft deleted');
```
