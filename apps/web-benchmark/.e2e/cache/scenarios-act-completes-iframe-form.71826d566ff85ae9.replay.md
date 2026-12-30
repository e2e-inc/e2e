---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes iframe-form
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 71826d566ff85ae9bb3fded8243b1ddcd3158318023ff01df26c37f4086f2637
call: 84a6cfe4b8a0566573ec78aa719c0cb1a104ac82992edf3268a156d2a68a0eec
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: de290e3616d21d63a2983db6840f5fc2e551c950b7a99c01108e942426875426
summary: Read the coupon code from the coupon frame, entered it in the checkout frame, and applied it. The page confirms “Coupon applied.”
---

```js
const couponText = screen.frameLocator('iframe[title="coupon-frame"]').getByText(/Your coupon code:/);
await expect(couponText).toBeVisible();
const displayed = await couponText.textContent();
const coupon = displayed.split(':').slice(1).join(':').trim();
const form = screen.frameLocator('iframe[title="checkout-frame"]');
const input = form.getByRole('textbox', 'Coupon code');
await input.fill(coupon);
await form.getByRole('button', 'Apply').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Coupon applied');
```
