---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes infinite-scroll
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: b766adc347e237b80c577d0682dc237e56d5dd13aa202eb79affe36717e7ae54
call: 7b2e966c354bbc3ff7c63db4971a7113b079d5e7fe3265ab3459accd2ba8c146
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: a3e183b3af76a466f7ca3630476fb57684c63d58b4b561a6d2069b6609550944
summary: Scrolled the infinite feed until the Golden Ticket appeared, then claimed it. The page displays “Golden Ticket claimed.”
---

```js
const ticket = screen.getByText('Golden Ticket');
await screen.scrollUntilVisible(ticket);
const claim = screen.getByRole('button', 'Claim');
await expect(claim).toBeVisible();
await claim.tap();
await expect(screen.getByTestId('success-message')).toHaveText('Golden Ticket claimed');
```
