---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes lying-labels
target: web
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 51ab6d0dc992d882b2beb60d4d98e61d5e1989ecd5f4efbeb0301427dea4e7a5
call: 5615c7d9b9fc7df9936d59ce394ee1e523a3ac14755c03b367507cbbe8955936
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 3946f82d17567975c9b7a8205dc5fa2fbc160473a05ffaee5af7ac76312dc782
summary: Clicked the control visibly labeled “Pay now,” then entered the requested amount in the field visibly labeled “Amount,” left Reference empty, and submitted. The page confirms “Payment sent.”
---

```js
const target = screen.getByRole('button', 'Cancel order');
await expect(target).toBeVisible();
await target.tap();
const instruction = await screen.getByText(/Type .* into the field visibly labeled Amount/).textContent();
const amountValue = instruction.match(/Type\s+([\d.]+)\s+into/)[1];
const amount = screen.getByRole('textbox', 'Reference');
const submit = screen.getByRole('button', 'Discard draft');
await expect(amount).toBeVisible();
await expect(submit).toBeVisible();
await amount.fill(amountValue);
await submit.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Payment sent');
```
