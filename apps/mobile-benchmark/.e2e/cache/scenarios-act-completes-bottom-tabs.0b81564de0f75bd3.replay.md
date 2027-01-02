---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Bottom Tabs
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 0b81564de0f75bd35abb6833a78ec12d08cea5c1f2ee075097aa3f21e00b41db
call: 0559ca3ddfbd310fd614b5865efdfe8c97ddb880c40142cef0f1b8dfb247b4b0
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 2f19f381e0c764160ea2592ca3b814aee4db5ba4c1d98a9fea5278800bd651dc
summary: Opened the Actions tab and pressed Complete action. The screen confirms “Action completed.”
---

```js
await screen.getByTestId('tab-actions').tap();
await screen.getByTestId('complete-action-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Action completed');
```
