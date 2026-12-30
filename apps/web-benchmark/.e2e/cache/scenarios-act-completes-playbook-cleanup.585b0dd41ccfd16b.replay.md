---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes playbook-cleanup
target: web
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 585b0dd41ccfd16bfcb87029059dc67fec06163bf82dd31bde18323a553a3de2
call: 9bb4925ff16d982a7c78ec9a26ca0ec9f96723eba0073ae2d9bb7bf00119f284
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 85b00d5603e04e14506129ac2acab76fdec4eda5c92c06c863fd3f3fbb6811a0
summary: Deleted and confirmed removal of “Launch Approval Draft,” then searched for its exact name. The page displays “No playbooks match ‘Launch Approval Draft’.”
---

```js
const actions = screen.getByRole('button', 'More actions for Launch Approval Draft');
await expect(actions).toBeVisible();
await actions.tap();
const del = screen.getByRole('menuitem', 'Delete');
await expect(del).toBeVisible();
await del.tap();
const remove = screen.getByRole('button', 'Remove');
await expect(remove).toBeVisible();
await remove.tap();
const search = screen.getByRole('searchbox', 'Search playbooks');
await search.fill('Launch Approval Draft');
const result = screen.getByTestId('success-message');
await expect(result).toHaveText('No playbooks match "Launch Approval Draft".');
```
