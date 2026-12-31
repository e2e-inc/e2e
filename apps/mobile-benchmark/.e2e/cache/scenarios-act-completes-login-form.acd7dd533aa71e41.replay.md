---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Login Form
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: acd7dd533aa71e41f46d5c4393afaa53712dc8af3e8deeeca5af309f677f6d5b
call: f95f10175a4c70bcd9318692f4c6f6dd207da7d2db9b4c17eb4a1a7fac870b2c
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: e801c28e54121f7097481aed5c743c309ec30c42d1847d27fc5f7837756263d6
summary: Entered tester@tester.army and the provided password, then submitted the login form. The screen shows “Logged in successfully.”
---

```js
await screen.getByTestId('email-input').fill('tester@tester.army');
await screen.getByTestId('password-input').fill(secrets['benchmark.password']);
await screen.getByTestId('login-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');
await expect(screen.getByRole('group', 'Log out')).toBeVisible();
```
