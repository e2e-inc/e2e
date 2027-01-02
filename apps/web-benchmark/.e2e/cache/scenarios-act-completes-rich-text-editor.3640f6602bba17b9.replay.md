---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes rich-text-editor
target: web
kind: act
actions: 13
provider: gateway
model: openai/gpt-6-luna-fast
key: 3640f6602bba17b9ad5cda72977a0487f4336197fa10cc7e14f5139d8a4c9334
call: 8fd59fe200ec1b5a4fbcd08637dddbef51d2f75f7467f24a6648b2544317a2f8
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 1808ff2d40dd1f777e0f75830071ca4279d2e8da1f1cbaef2b8e29fd08fec867
summary: Entered “release approved,” selected only “approved,” applied bold, and checked the document. The page confirmed “Document approved.”
---

```js
await screen.getByTestId('editor').fill('release approved');
await screen.getByTestId('editor').press('Control+Shift+ArrowLeft');
await screen.getByTestId('editor').press('End');
await screen.getByTestId('editor').press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.keyboard.press('Shift+ArrowLeft');
await screen.getByTestId('bold-button').tap();
await screen.getByTestId('check-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Document approved');
```
