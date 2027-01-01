---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Bottom Tabs
target: ios-simulator
kind: act
actions: 2
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: f3c3fe428cfa9cbeb68e2861ba7357e17913c5e1ad25be7e33e65ac7c0fb2b38
call: a98456cc0d9a798fb8944ac36bb481fdb5de82e7fe1e83c1f11fbb948cc458af
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: 08df491af0bbc2342369a776fd9c3d825f04b3a05c4b28ac0d92f5483ba9a514
summary: Opened the Actions tab and pressed its action button. The screen shows “Action completed.”
---

```js
await screen.getByTestId('tab-actions').tap();
await screen.getByTestId('complete-action-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Action completed');
```
