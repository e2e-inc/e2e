---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Error Recovery
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 936008865af1fd815a098f419b4dd560d5ade791f7514973f209b700e5059f98
call: 6f5042605d2565efc010ebf91850a2105c093a6a3df9fc42122222c6ab4352fa
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: ab7c182a2535d223a6a976260a3b1aa78c04a054ec9ab3a9bc0f2730bae6b5c7
summary: Retried the failed drafts load, then deleted the Untitled draft and confirmed the deletion. The screen shows “Draft deleted.”
---

```js
await screen.getByTestId('retry-button').tap();
await screen.getByTestId('delete-draft').tap();
await screen.getByTestId('confirm-delete').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Draft deleted');
```
