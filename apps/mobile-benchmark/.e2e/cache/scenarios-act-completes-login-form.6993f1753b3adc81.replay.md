---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Login Form
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 6993f1753b3adc819b47091aed58eab038c67d93a03cfa9927259086cc0a3881
call: f95f10175a4c70bcd9318692f4c6f6dd207da7d2db9b4c17eb4a1a7fac870b2c
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 3e8652d1baf7be5c76c2ed4755d1fd54074c77f836ee4afed3bf5991e52c89cd
summary: Logged in with tester@tester.army and verified the screen shows “Logged in successfully.”
---

```js
const email = screen.getByRole('textbox', 'Email');
const password = screen.getByRole('textbox', 'Password');
const login = screen.getByRole('group', 'Log in');
await expect(email).toBeVisible();
await expect(password).toBeVisible();
await expect(login).toBeVisible();
await email.fill('tester@tester.army');
await password.fill(secrets['benchmark.password']);
await login.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
```
