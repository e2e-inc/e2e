---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::scroll_to brings the footnote into view
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 961774cf9b659bae7a455f961eb05f592bc9446b5827bf3fb5628da03559e08e
call: a311e6fa7eae2c15594c88e39eee72529c0c14ba80ae510b037a80f5f9d13b14
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 464805a9d64377d4884929ed3622613af09767ba0d704e7f3423721e449a0a9f
summary: Scrolled to the Footnote at the bottom of the page; the Footnote state now reads “in view.”
---

```js
await screen.scrollUntilVisible(screen.getByText('Footnote'));
await expect(screen.getByRole('status', 'Footnote state')).toHaveText('in view');
```
