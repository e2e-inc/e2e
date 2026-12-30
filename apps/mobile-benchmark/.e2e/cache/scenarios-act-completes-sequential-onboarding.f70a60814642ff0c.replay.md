---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Sequential Onboarding
target: android-emulator
kind: act
actions: 10
provider: gateway
model: openai/gpt-6-luna-fast
key: f70a60814642ff0cee41ba7fba9747bfb95800c289026103cba42b6cd9214b68
call: 106d7d1081e19ead7323e13b3374f8118a38c5fb672ccbcaf9d983bfa8160d6d
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 718f26c254c25feeea7d85bc61bbc06c62c58ae599c259c932272fe90e306b05
summary: Completed the three-step onboarding with jane@example.com, Jane Merchant, and the phone number shown by the form. The success screen confirms “Onboarding complete” and echoes the submitted email, name, and phone.
---

```js
const email = screen.getByPlaceholder('e.g. jane@example.com');
await expect(email).toBeVisible();
await email.fill('jane@example.com');
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
const first = screen.getByTestId('first-name-input');
const last = screen.getByTestId('last-name-input');
await expect(first).toBeVisible();
await expect(last).toBeVisible();
await first.fill('Jane');
await last.fill('Merchant');
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
const tree = await screen.tree();
const match = tree.match(/e\.g\. ([0-9]+)/);
if (!match) throw new Error('Phone example not found');
const phone = screen.getByTestId('phone-input');
await phone.fill(match[1]);
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Onboarding complete');
await expect(screen.getByTestId('echo-email')).toHaveText('jane@example.com');
await expect(screen.getByTestId('echo-name')).toHaveText('Jane Merchant');
await expect(screen.getByTestId('echo-phone')).toBeVisible();
```
