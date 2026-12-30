---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::a right-click opens the file menu and Rename renames the file
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 1c836daf351ec0d4a0c890c1769f602db193654177a46e5f5c4efd049d7af201
call: 5dc664dabf9d05baa99451a35224debf6f918af8f1945d454858e3f0875f6b90
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: d160f22ae7a498b968a9259e256a4c31f769e416ce55df84233c9470b4b2b30b
summary: Right-clicked report.pdf to open its context menu, selected Rename, and verified the file state reports it was renamed to summary.pdf; summary.pdf is visible.
---

```js
const file = screen.getByText('report.pdf');
await expect(file).toBeVisible();
await file.secondaryTap();
await screen.getByRole('menuitem', 'Rename').tap();
await expect(screen.getByRole('status', 'File state')).toHaveText('report.pdf renamed to summary.pdf');
await expect(screen.getByText('summary.pdf')).toBeVisible();
```
