---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Broken Accessibility
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: 06147e719849301b6621513903a259d254ed2b8ee294934a355f133deee73fa4
call: 2ff3674c53f0700b4eea1cc61d06a1aefdc593eb32f54dbe83113ac46e2c651c
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 2accff33231cbdeddf91f748c059c1fd97994ae25fe676283a1442f39d408d98
summary: Tapped the green circle, read the displayed code from the screen, entered it, and pressed the arrow. The screen now shows “Access granted.”
---

```js
await screen.tapAt({ x: '59%', y: '58%' });
const instruction = screen.getByText(/Enter the code/i);
await expect(instruction).toBeVisible();
const prompt = await instruction.textContent();
const match = prompt.match(/\d+/);
if (!match) throw new Error('Code not found');
const code = screen.getByRole('textbox');
const arrow = screen.getByRole('group', '→');
await expect(code).toBeVisible();
await expect(arrow).toBeVisible();
await code.fill(match[0]);
await arrow.tap();
await expect(screen.getByText('Access granted')).toBeVisible();
```
