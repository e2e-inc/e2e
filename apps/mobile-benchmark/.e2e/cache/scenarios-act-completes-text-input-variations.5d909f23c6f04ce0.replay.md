---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Text Input Variations
target: android-emulator
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 5d909f23c6f04ce0057f7a5134be05a47545c17df02458a8794152fe79f1d2b8
call: d10e3cbb68b8017a1b356c54b78f127d7c3628124c5487dcd2a149dd7bcc2712
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 45011d0708125d4f1b94afd3a49e6d9d123ae2e01e7740057ef481836c1141c3
summary: Filled the username, four-digit PIN, and notes with more than ten characters, submitted the form, and verified the “Form submitted” confirmation.
---

```js
const username = screen.getByTestId('username-input');
const pin = screen.getByTestId('pin-input');
const notes = screen.getByTestId('notes-input');
const submit = screen.getByTestId('submit-button');
await username.fill('river');
await pin.fill('4826');
await notes.fill('These are my notes.');
await expect(submit).toBeEnabled();
await submit.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Form submitted');
```
