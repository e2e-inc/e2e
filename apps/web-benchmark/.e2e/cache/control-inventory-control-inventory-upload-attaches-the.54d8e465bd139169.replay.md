---
format: replay-1
test: tests-agent/control-inventory.e2e.ts::control inventory::upload attaches the named project files
target: web
kind: act
actions: 1
provider: gateway
model: openai/gpt-6-luna-fast
key: 54d8e465bd1391692f9eb75aa80e77edcc03572b8bf9f97b17cba0dfe3e6bc43
call: 601ed24612ab7d2d6f766c5c5490dd36662178736f5cac4b1d359981cded3621
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: ba4dd7fe19ecbb3366f38cde45848b8e6f03a1a79191697fc904e7c416293d80
summary: Attached both requested files. The Attachments state shows attachment.txt and second.txt.
---

```js
const input = screen.getByRole('button', 'Attachments');
await expect(input).toBeVisible();
await input.setInputFiles(params.files);
await expect(screen.getByRole('status', 'Attachments state')).toHaveText('attachment.txt, second.txt');
```
