---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes playbook-cleanup
target: web
kind: act
actions: 4
provider: gateway
model: openai/gpt-6-luna-fast
key: 2808e053db5ec2afd1e57ea41097c5f3760088de5d8b1cbcd80d98ce46e1a80e
call: 9bb4925ff16d982a7c78ec9a26ca0ec9f96723eba0073ae2d9bb7bf00119f284
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 75067ce312ac86e6502d3d4368bce23f9c18d7f46160c4b972ca759658b2d563
summary: "Removed \"Launch Approval Draft\" after confirming the removal, then searched its exact name. The page reports: No playbooks match \"Launch Approval Draft\"."
---

```js
await screen.getByRole('button', 'More actions for Launch Approval Draft').tap();
await screen.getByRole('menuitem', 'Delete').tap();
await screen.getByRole('button', 'Remove').tap();
await screen.getByRole('searchbox', 'Search playbooks').fill('Launch Approval Draft');
await expect(screen.getByTestId('success-message')).toHaveText('No playbooks match "Launch Approval Draft".');
```
