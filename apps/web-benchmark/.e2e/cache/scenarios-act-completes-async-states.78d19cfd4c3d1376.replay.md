---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes async-states
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 78d19cfd4c3d1376fd35016b6f8002fbe257b476cb304e95ba2f57e974dbb371
call: 27f42e3185e96a8268da8ea475e818e0a59bb1b44e3cd38cb3a1713c91012268
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 8a0d6a25b73804c99ff01af13054ef791d692ebb4aaf99d21f86416a3278e3d4
summary: Loaded the scenario, sent the code once, read the verification code from the toast, entered it, and submitted after Verify enabled. The page shows “Code verified successfully.”
---

```js
const send = screen.getByRole('button', 'Send code');
await expect(send).toBeEnabled();
await send.tap();
const toast = screen.getByTestId('toast');
const input = screen.getByRole('textbox', 'Verification code');
const verify = screen.getByRole('button', 'Verify');
const shown = await toast.textContent();
const code = shown.match(/\d+/)?.[0];
if (!code) throw new Error('Verification code was not readable');
await input.fill(code);
await expect(verify).toBeEnabled();
await verify.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Code verified successfully');
```
