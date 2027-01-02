---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes context-menu-trap
target: web
kind: act
actions: 5
provider: gateway
model: openai/gpt-6-luna-fast
key: a034e6f56a3d11e4ebdeb5b0795b1b3404be5b265eb589568b4130b40fdc784d
call: fb95882c82a4b875c3a94b91970f30ea9fd2b52260fbc0eb972d1fa76eb92e3b
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: c9ca84a0bf2c52b700cf996bbd939e5b9b81ff50fb1c624ca74c4b56c3434693
summary: "Renamed report.pdf to summary.pdf. The file list now shows summary.pdf, and the page confirms: “File renamed to summary.pdf.”"
---

```js
await screen.getByText('report.pdf').secondaryTap();
await screen.getByRole('button', 'More actions for report.pdf').tap();
await screen.getByRole('button', 'Rename').tap();
await screen.getByRole('textbox', 'New file name').fill('summary.pdf');
await screen.getByRole('button', 'Save').tap();
await expect(screen.getByText('summary.pdf')).toBeVisible();
await expect(screen.getByTestId('success-message')).toHaveText('File renamed to summary.pdf');
```
