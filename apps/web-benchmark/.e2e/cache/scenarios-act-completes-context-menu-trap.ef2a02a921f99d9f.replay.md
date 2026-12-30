---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes context-menu-trap
target: web
kind: act
actions: 5
provider: gateway
model: openai/gpt-6-luna-fast
key: ef2a02a921f99d9faaf5a53a862e661499eb9d46c41f2b9589a8b9dd68bed742
call: fb95882c82a4b875c3a94b91970f30ea9fd2b52260fbc0eb972d1fa76eb92e3b
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: fdb93ea3e43dbfe11afc3c134350918780c0daba320011e7399c368b64f32c23
summary: Renamed report.pdf to summary.pdf using the file’s actions menu. The file list now shows summary.pdf and the confirmation message “File renamed to summary.pdf.”
---

```js
const file = screen.getByText('report.pdf');
await expect(file).toBeVisible();
await file.secondaryTap();
await screen.getByRole('button', 'More actions for report.pdf').tap();
await screen.getByRole('button', 'Rename').tap();
const name = screen.getByRole('textbox', 'New file name');
await name.fill('summary.pdf');
await screen.getByRole('button', 'Save').tap();
await expect(screen.getByText('summary.pdf')).toBeVisible();
await expect(screen.getByTestId('success-message')).toHaveText('File renamed to summary.pdf');
await expect(screen.getByText('report.pdf')).toHaveCount(0);
```
