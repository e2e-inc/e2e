---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Bottom Tabs
target: android-emulator
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: ae7a48bb6d32b3228ab25ad5b7b868b6b51b472052974705c4f3ce06992daffe
call: 0559ca3ddfbd310fd614b5865efdfe8c97ddb880c40142cef0f1b8dfb247b4b0
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: eabc395106bdbb07cf68c71fe1e7feedf6f2e2757d66497fc22f5780dad7b9fa
summary: Opened the Actions tab and pressed its action button. The screen confirms “Action completed.”
---

```js
const tab = screen.getByRole('tab', '⏷, Actions');
await expect(tab).toBeVisible();
await tab.tap();
const button = screen.getByTestId('complete-action-button');
await expect(button).toBeVisible();
await button.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Action completed');
```
