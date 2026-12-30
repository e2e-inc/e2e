---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Choice Controls
target: android-emulator
kind: act
actions: 7
provider: gateway
model: openai/gpt-6-luna-fast
key: 5eec3404190332d9019f3e0e64a3af4ddfa419600b927acded0fcb83f67888ff
call: 3ed66e2722479023f2cab648b0d8387181512d94b605ddc7f1cee6d72d388170
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 9fd3e58f638b2e5375970a981278ffa35d6295b75ebfb0d8176d12637077bfaf
summary: "Selected Medium, Cheese, and Olives; enabled rush delivery, confirmed the keyboard was not visible before placing the order, and verified the confirmation: “Order placed: Medium with Cheese, Olives (rush).”"
---

```js
await screen.getByRole('radio', 'Medium').tap();
await screen.getByRole('checkbox', 'Cheese').tap();
await screen.getByRole('checkbox', 'Olives').tap();
await screen.getByRole('switch').tap();
await screen.getByRole('textbox', 'Ring the doorbell twice').tap();
await screen.getByRole('radio', 'Medium').tap();
await expect(screen.getByRole('group', 'Place order')).toBeEnabled();
await screen.getByRole('group', 'Place order').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order placed: Medium with Cheese, Olives (rush)');
```
