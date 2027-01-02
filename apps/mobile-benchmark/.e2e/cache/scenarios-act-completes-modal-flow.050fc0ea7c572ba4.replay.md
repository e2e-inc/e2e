---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Modal Flow
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 050fc0ea7c572ba4151d67455118bdd16254f258e435cd2d279aafe6d09151ad
call: d6c809f9846af8a3d1580bf5f2154efcead49e5a3cb08678872348a95bd50f26
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 4d9731910772eacb2f55496fb2a6a20253276e4d9144713f2351333e4807f5fb
summary: Opened the modal, continued, and confirmed the native alert. The screen now shows “Flow completed.”
---

```js
await screen.getByTestId('open-modal-button').tap();
await screen.getByTestId('continue-button').tap();
await screen.getByTestId('android:id/button1').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Flow completed');
```
