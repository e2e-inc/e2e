---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes rich-text-editor
target: web
kind: act
actions: 16
provider: gateway
model: openai/gpt-6-luna-fast
key: 75de5192a8793c2b6461a865f6441e0fa549503e74b4fdc13f731a1b1a8eb4de
call: 8fd59fe200ec1b5a4fbcd08637dddbef51d2f75f7467f24a6648b2544317a2f8
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: e1f4c581a18f83814f8606a480622d7bf3e1243672856d5a934475cde48185bc
summary: Entered “release approved,” made only “approved” bold, and checked the document. The page confirmed “Document approved.”
---

```js
{
  const editor = screen.getByTestId('editor');
  await expect(editor).toBeVisible();
  await editor.fill('release approved');
  await editor.press('Control+Shift+ArrowLeft');
}
{
  const editor = screen.getByTestId('editor');
  await editor.press('ArrowRight');
  await editor.press('Control+Shift+ArrowLeft');
}
{
  await screen.tapAt({x:'38%', y:'33.5%'});
  const editor = screen.getByTestId('editor');
  await editor.press('Control+Shift+ArrowLeft');
}
{
  const editor = screen.getByTestId('editor');
  await editor.tap();
  await editor.press('End');
  await editor.press('Shift+Control+ArrowLeft');
}
await screen.keyboard.press('End');
await screen.keyboard.press('Shift+Control+ArrowLeft');
const editor = screen.getByTestId('editor');
await editor.fill('release ');
await editor.press('End');
await screen.getByTestId('bold-button').tap();
await screen.keyboard.type('approved');
await screen.getByTestId('check-button').tap();
const success = screen.getByTestId('success-message');
await expect(success).toHaveText('Document approved');
```
