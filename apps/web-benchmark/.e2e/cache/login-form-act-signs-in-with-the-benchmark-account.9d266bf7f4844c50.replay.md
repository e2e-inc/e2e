---
format: replay-1
test: tests-agent/login-form.e2e.ts::act signs in with the benchmark account
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 9d266bf7f4844c5045feb7464960d8030d22944198de95888295d3655961c97f
call: cd84ce113237ef85b099ed8a373179d6f6f2609cd75cac7cb37d3aee21ba6daf
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: fdb1764660f7b47bc83bcb629be9a94713b1612ee771470772ffc5436e4cb24b
summary: Submitted the benchmark email and password. The login form displayed “Logged in successfully” and a Log out button.
---

```js
const email = screen.getByRole('textbox', 'Email');
const password = screen.getByRole('textbox', 'Password');
const login = screen.getByRole('button', 'Log in');
await expect(email).toBeVisible();
await expect(password).toBeVisible();
await expect(login).toBeEnabled();
await email.fill('tester@tester.army');
await password.fill(secrets['benchmark.password']);
await login.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
```
