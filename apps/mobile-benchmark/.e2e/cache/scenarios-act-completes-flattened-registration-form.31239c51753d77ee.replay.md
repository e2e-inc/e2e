---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Flattened Registration Form
target: android-emulator
kind: act
actions: 5
provider: gateway
model: openai/gpt-6-luna-fast
key: 31239c51753d77ee1092ea44bda303ef3a367bcb27ace62691365994ecc3c137
call: ee2509a48332c4b5c96155576d5fc807807c537b772de6d17a4c50e5fb50d274
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 3bc3ae9802ed0ccf3aa8d193952c10e51b6c8aa5201d3af65558cf951241fa13
summary: Filled the registration form with the requested name, email, and password, submitted it, and verified the screen says “Account created.”
---

```js
const fields = screen.getByRole('textbox');
await expect(fields).toHaveCount(4);
await fields.nth(0).fill('Ada');
await fields.nth(1).fill('Lovelace');
await fields.nth(2).fill('ada@example.com');
await fields.nth(3).fill('Lovelace1815');
await screen.getByRole('group', 'CREATE ACCOUNT').tap();
await expect(screen.getByText('Account created')).toBeVisible();
```
