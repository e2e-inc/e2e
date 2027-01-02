---
format: replay-1
test: tests-agent/login-form.e2e.ts::act signs in with the benchmark account
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 885bc01d7efce772184ffbdf58a63d167eaf27cffdede6c86f16cbe378d888d6
call: cd84ce113237ef85b099ed8a373179d6f6f2609cd75cac7cb37d3aee21ba6daf
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: c1d30117ae567ed6324beb51220a0305c4198d573405118db51cf2fd833aec48
summary: Logged in with the benchmark account; the screen shows “Logged in successfully” and a Log out button.
---

```js
await screen.getByTestId('email-input').fill('tester@tester.army');
await screen.getByTestId('password-input').fill(secrets['benchmark.password']);
await screen.getByTestId('login-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
```
