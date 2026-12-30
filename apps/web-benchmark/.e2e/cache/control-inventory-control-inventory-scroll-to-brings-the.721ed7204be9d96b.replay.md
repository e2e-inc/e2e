---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::scroll_to brings the footnote into view
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 721ed7204be9d96b8a99545287e35748c946dbc1cec5a6fded7b3189fcd78b24
call: a311e6fa7eae2c15594c88e39eee72529c0c14ba80ae510b037a80f5f9d13b14
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 3fd57e7a7904f64fd3daea6633f3835c48afe1b9d9cb933743ce6de7ac41697f
summary: Scrolled the Footnote paragraph into view; the Footnote state reads “in view.”
---

```js
const footnote = screen.getByText('Footnote', { exact: true });
await expect(footnote).toBeVisible();
await footnote.scrollIntoView();
await expect(screen.getByRole('status', 'Footnote state')).toHaveText('in view');
```
