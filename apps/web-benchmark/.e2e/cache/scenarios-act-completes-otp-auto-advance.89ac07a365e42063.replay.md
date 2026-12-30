---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes otp-auto-advance
target: web
kind: act
actions: 6
provider: gateway
model: openai/gpt-6-luna-fast
key: 89ac07a365e420638b3345e7ae8057f99200db3c3cb4d9e8ef0b7793a571fb85
call: df9b2d81cd6b49a586ed1ff444e62d67ca551aa9f03270039f9c0cef424108a7
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 1621ade035df0dc0ecb2346c59b30680f3ff49371e797101ebc243ecf5779684
summary: Entered the six-digit code shown by the page into the segmented inputs. The page displayed “Code verified,” and that success message was verified.
---

```js
const prompt = await screen.getByText(/Enter code/).textContent();
const code = prompt.match(/\d{6}/)[0];
for (let i = 0; i < code.length; i++) {
  await screen.getByTestId(`otp-input-${i}`).fill(code[i]);
}
await expect(screen.getByTestId('success-message')).toHaveText('Code verified');
```
