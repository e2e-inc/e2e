---
'@e2e-dev/mobile': patch
---

Add `screen.keyboard.bounds()` to check whether a control fits above the soft keyboard on iOS and Android.

```ts
const reply = screen.getByTestId('latest-reply');
await expect.poll(async () => {
  const before = await screen.keyboard.bounds();
  const box = await reply.boundingBox();
  const after = await screen.keyboard.bounds();
  if (!before || !after || before.y !== after.y) throw new Error('Expected a stable, open keyboard');
  if (!box || box.width <= 0 || box.height <= 0) throw new Error('Expected a reply with bounds');
  return box.y + box.height - after.y;
}).toBeLessThanOrEqual(0);
```

See [`keyboard.bounds()`](https://e2e.com/docs/reference/mobile#keyboard-bounds).
