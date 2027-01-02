---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Text Input Variations
target: android-emulator
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: f99f595aeb59d4d59a0ae038d301f7c22c74a42e989820ddff02c570c90c7cff
call: d10e3cbb68b8017a1b356c54b78f127d7c3628124c5487dcd2a149dd7bcc2712
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 73f36a07c03426e5cf9ec06d16c37beef7c6147a8cb50a8971b60609c9250954
summary: Filled username, 4-digit PIN, and 21-character notes, then submitted. The screen shows “Form submitted.”
---

```js
await screen.getByTestId('username-input').fill('tester');
await screen.getByTestId('pin-input').fill('4826');
await screen.getByTestId('notes-input').fill('These are test notes.');
await screen.getByTestId('submit-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Form submitted');
```
