---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Sequential Onboarding
target: android-emulator
kind: act
actions: 10
provider: gateway
model: openai/gpt-6-luna-fast
key: d6d529d3a121619a301a22c7a08abb47234ee8a0921e4bd1762f7d817fed578f
call: 106d7d1081e19ead7323e13b3374f8118a38c5fb672ccbcaf9d983bfa8160d6d
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 52db524e402aac1beaaf9cb938ea3368a626d4cd77189c96fcb55fbca3e2f4a7
summary: Completed all three onboarding steps, dismissing the keyboard before each Continue. The success screen shows jane@example.com, Jane Merchant, and 0612435678.
---

```js
await screen.getByTestId('email-input').fill('jane@example.com');
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
await screen.getByTestId('first-name-input').fill('Jane');
await screen.getByTestId('last-name-input').fill('Merchant');
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
await screen.getByTestId('phone-input').fill('0612435678');
await screen.keyboard.dismiss();
await screen.getByTestId('continue-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Onboarding complete');
await expect(screen.getByTestId('echo-email')).toHaveText('jane@example.com');
await expect(screen.getByTestId('echo-name')).toHaveText('Jane Merchant');
await expect(screen.getByTestId('echo-phone')).toHaveText('0612435678');
```
