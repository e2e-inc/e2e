---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Text Input Variations
target: ios-simulator
kind: act
actions: 4
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: d0aa443a093da1d4ce82ab8bce9c915ec9fc4dc6cc2452c4f7af3deb3383a686
call: 7f48453f2afed2ef4802e41b571ded70b82d84b2bafd0cfaaee5817e8fc6dec8
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 9ecbeda4f7f07181d7deb37e6f2e5d954accd820794967c733bbd878b2952290
summary: Entered username testuser, PIN 1234, and notes “This is a test note.”, then submitted. The screen shows “Form submitted.”
---

```js
await screen.getByTestId('username-input').fill('testuser');
await screen.getByTestId('pin-input').fill('1234');
await screen.getByTestId('notes-input').fill('This is a test note.');
await screen.getByTestId('submit-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Form submitted');
```
