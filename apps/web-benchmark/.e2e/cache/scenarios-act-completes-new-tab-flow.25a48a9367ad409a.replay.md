---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes new-tab-flow
target: web
kind: act
actions: 5
provider: gateway
model: openai/gpt-6-luna-fast
key: 25a48a9367ad409a31477a59266b3dcd3564c72bdfc51e29504c326b0bc86593
call: 54f3f8ab35e6dd59e36ac197ff60935bdfb9e8fb0a95428d93deb85ca2f9d8ef
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 0243c4db2a479e1a4eaf1ba586ea9ad4f7564e6a53c85087657f6bf63ee92970
summary: Opened the verification tab, read its displayed code, returned to the original tab, entered the code, and verified successfully.
---

```js
const open = screen.getByRole('button', 'Open verification tab');
await expect(open).toBeVisible();
await open.tap();
await screen.switchTab(2);
const code = await screen.getByText(/TAB-/).textContent();
await screen.switchTab(1);
const input = screen.getByRole('textbox', 'Verification code');
await expect(input).toBeVisible();
await input.fill(code);
await screen.getByRole('button', 'Verify').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Verified successfully');
```
