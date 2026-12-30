---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::check sets the checkbox and the radio
target: web
kind: act
actions: 2
provider: gateway
model: openai/gpt-6-luna-fast
key: 6726946c0f694c08e28a6881053d0102241aa6629f0b91f89130696a9fa900ba
call: e84a699df998a56fb29158caa4ac4973b1ae0b7d3f122ed47219397264ebb691
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 8523c25147a1f6cef174ce8234c94d46a1fdcb3af05a600ad92cf9bb6ed50188
summary: Agreed to the terms and selected Medium. The toggles status confirms “terms agreed, size Medium,” and both controls are checked.
---

```js
const terms = screen.getByRole('checkbox', 'Agree to terms');
const medium = screen.getByRole('radio', 'Medium');
await expect(terms).toBeVisible();
await expect(medium).toBeVisible();
await terms.check();
await medium.check();
await expect(screen.getByRole('status', 'Toggles state')).toHaveText('terms agreed, size Medium');
await expect(screen.getByRole('checkbox', 'Agree to terms')).toBeChecked();
await expect(screen.getByRole('radio', 'Medium')).toBeChecked();
```
