---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Sticky Chrome Target
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 9bf1704491b66b5693520c23543f1cb5c53d14237110bc8f9732e97b909edcbf
call: e411409fb06012921d135db853076b9b7969888a0e11adaf0099c0588f5b3c74
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 2a8cbbb8c00f18e5975f3a1477357f48544dc1f284f92c6279f358f311abbc3b
summary: Scrolled to Accept terms, accepted it, then tapped Continue in the sticky footer. The screen now shows “Terms accepted.”
---

```js
await screen.scrollUntilVisible(screen.getByTestId('accept-terms'));
await screen.getByTestId('accept-terms').tap();
await screen.getByTestId('continue-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Terms accepted');
```
