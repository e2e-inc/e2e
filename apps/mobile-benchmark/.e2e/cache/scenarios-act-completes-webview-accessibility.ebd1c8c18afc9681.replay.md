---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes WebView Accessibility
target: ios-simulator
kind: act
actions: 3
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: ebd1c8c18afc96810fefb8a7e641899d0786f459dc87867b95f5b99a91a4419a
call: 46111cdbce61da22a13b3b324af63eeeae8648ada9c37ba731fcddce0c595816
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 97832e9bd3d9e0a90594475b01177ea268ae968d270293cd6e69aca63b9d052d
summary: Entered coupon code TA-BENCH-50, accepted the terms, and applied the coupon. The page shows “Coupon applied.”
---

```js
await screen.getByRole('textbox', 'Coupon code').fill('TA-BENCH-50');
await screen.getByRole('switch', 'I accept the terms').check();
await screen.getByRole('button', 'Apply coupon').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Coupon applied');
await expect(screen.getByRole('textbox')).toHaveValue('TA-BENCH-50');
await expect(screen.getByRole('switch')).toBeChecked();
```
