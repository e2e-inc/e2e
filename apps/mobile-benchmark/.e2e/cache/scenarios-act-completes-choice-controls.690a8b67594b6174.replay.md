---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Choice Controls
target: ios-simulator
kind: act
actions: 7
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: 690a8b67594b61745c6f5013af562969801e105b100603bc6944d49752eeecc0
call: 212e03169379ef2d03879249516f689e75d197575f2e99274cb62728a2807160
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: d2b56801d0f9af13762b7a5cc45a0d70359ee484b1ead6ca5a76e9fb32cfae06
summary: "Selected Medium, checked exactly Cheese and Olives, enabled rush delivery, focused then dismissed the keyboard, and placed the order. The app shows “Order placed: Medium with Cheese, Olives (rush)”."
---

```js
await screen.getByTestId('size-medium').tap();
await screen.getByTestId('topping-cheese').tap();
await screen.getByTestId('topping-olives').tap();
await screen.getByTestId('rush-delivery').tap();
await screen.getByTestId('delivery-notes').tap();
await screen.keyboard.dismiss();
await screen.getByTestId('place-order').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order placed: Medium with Cheese, Olives (rush)');
```
