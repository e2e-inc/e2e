---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::a right-click opens the file menu and Rename renames the file
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: c89c39eed5762fcd9814ba081ae7b37bc80ecc0a970ab0a011d222e83ad891b9
call: 5dc664dabf9d05baa99451a35224debf6f918af8f1945d454858e3f0875f6b90
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: b3bbe4e151349adb869d8d63fb85373f7ae81b605dac3082e2e8748a33469f3a
summary: Right-clicked report.pdf to open its action menu, selected Rename, and the file list now shows summary.pdf with status “report.pdf renamed to summary.pdf.”
---

```js
await screen.getByText('report.pdf').secondaryTap();
await screen.getByText('report.pdf').secondaryTap();
await screen.getByRole('menuitem', 'Rename').tap();
await expect(screen.getByText('summary.pdf')).toBeVisible();
await expect(screen.getByRole('status', 'File state')).toHaveText('report.pdf renamed to summary.pdf');
```
