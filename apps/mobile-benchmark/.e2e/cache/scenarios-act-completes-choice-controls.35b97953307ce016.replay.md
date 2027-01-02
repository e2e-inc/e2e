---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Choice Controls
target: android-emulator
kind: act
actions: 6
provider: gateway
model: openai/gpt-6-luna-fast
key: 35b97953307ce016d0ac2a235d172e2a063b09e6db24359846ed30bd93c6eb88
call: 3ed66e2722479023f2cab648b0d8387181512d94b605ddc7f1cee6d72d388170
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: f78306b2056cf5d5ba801cbf7fd3ce150ad08f69ab42026dd6d857c53ced00fc
summary: "Selected Medium, Cheese, and Olives, enabled rush delivery, dismissed the keyboard, and placed the order. The confirmation reads “Order placed: Medium with Cheese, Olives (rush)”."
---

```js
await screen.getByTestId('size-medium').tap();
await screen.getByTestId('topping-cheese').tap();
await screen.getByTestId('topping-olives').tap();
await screen.getByTestId('rush-delivery').tap();
await screen.keyboard.dismiss();
await screen.getByTestId('place-order').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Order placed: Medium with Cheese, Olives (rush)');
```
