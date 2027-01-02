---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes sticky-chrome
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 8d33e9b4c2b18419be0404a217403e8c02c69f543123296e5be348478f8bcd80
call: 53ce167303f88635fd743789501034d80a8bd7dfba9d1a08385892bae6a98a24
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: bd25f0c498f528d87a81988504d7f0e313cc7b8f47c9eaf1d02bdca47c0d48ab
summary: Scrolled to the Accept terms button when it was clear of the sticky footer and clicked it once. The page now displays “Terms accepted.”
---

```js
await screen.getByTestId('accept-button').scrollIntoView();
await screen.getByTestId('accept-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Terms accepted');
```
