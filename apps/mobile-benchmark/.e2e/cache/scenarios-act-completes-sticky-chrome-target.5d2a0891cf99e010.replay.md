---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Sticky Chrome Target
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 5d2a0891cf99e010dea913cd93283efd38d74bcb82f972c3bfb14489b2850b43
call: e411409fb06012921d135db853076b9b7969888a0e11adaf0099c0588f5b3c74
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 1e558b7db72144af020a86b00cbb0e54cb0b8de2ed323320c8fa7db1fcb365f4
summary: Scrolled to and accepted the terms, then tapped Continue. The app displayed “Terms accepted.”
---

```js
await screen.scrollTo('bottom');
const accept = screen.getByTestId('accept-terms');
await expect(accept).toBeVisible();
await accept.tap();
const cont = screen.getByTestId('continue-button');
await expect(cont).toBeVisible();
await cont.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Terms accepted');
```
