---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Debounced Search
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: d0bf9ed81df5b60ffa70cda8f83ebeece547196a89d71865096b85afbf66be51
call: aa276018c612c9628bfd3fc5afe0d9e333fed332901b76a387ef7f0cfdc0d387
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 67e547a11664f2dd69808edd0ca8dcdb729868b5b50e374fa37a33f5be09ebe3
summary: Searched for “Benchmark Target,” selected the matching result once it loaded, and verified the success message “Selected Benchmark Target.”
---

```js
const input = screen.getByRole('textbox', 'Search…');
await expect(input).toBeVisible();
await input.fill('Benchmark Target');
const result = screen.getByTestId('result-Benchmark Target');
await expect(result).toBeVisible();
await result.tap();
const success = screen.getByTestId('success-message');
await expect(success).toBeVisible();
await expect(success).toHaveText('Selected Benchmark Target');
```
