---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes stale-dom
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 471c958c40ab7559ed55411bac4764b043f90163eb5804bc7293e16a0c339f93
call: e2908eb50440dad544b019317679aca60b09048ab4916f7db8fac4eadbffecf7
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 97ebc13951af2953f60b7e600f6a4196f7abddf5c7100c19f1dbcf578bbca9db
summary: "Clicked Tap me three times and verified Progress: 3 / 3 with the success message “Target clicked 3 times”."
---

```js
for (let i = 0; i < 3; i++) {
  const target = screen.getByRole('button', 'Tap me');
  await expect(target).toBeVisible();
  await target.tap();
}
await expect(screen.getByTestId('progress')).toHaveText('Progress: 3 / 3');
await expect(screen.getByTestId('success-message')).toHaveText('Target clicked 3 times');
```
