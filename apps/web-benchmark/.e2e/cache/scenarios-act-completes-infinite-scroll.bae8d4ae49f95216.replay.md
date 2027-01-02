---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes infinite-scroll
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: bae8d4ae49f95216f962febe98f6009a2f9ec6aa84cc7e599aa79d77533ad319
call: 7b2e966c354bbc3ff7c63db4971a7113b079d5e7fe3265ab3459accd2ba8c146
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: e64eeb6ff21cdc81c9bd5de3dca385f2014f1c1cb964e6b51c0283d760757039
summary: Scrolled the feed until the Golden Ticket loaded and clicked Claim; the page displays “Golden Ticket claimed.”
---

```js
await screen.getByTestId('feed').scrollUntilVisible(screen.getByText('Golden Ticket'));
await screen.getByTestId('claim-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Golden Ticket claimed');
```
