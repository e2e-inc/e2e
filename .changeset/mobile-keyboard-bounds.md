---
'@e2e-dev/mobile': patch
---

Add `screen.keyboard.bounds()` to check whether a control fits above the soft keyboard on iOS and Android.

```ts
const keyboard = await screen.keyboard.bounds();
const send = await screen.getByTestId('send').boundingBox();
if (!keyboard || !send) throw new Error('Expected the keyboard and Send button');
expect(send.y + send.height).toBeLessThanOrEqual(keyboard.y);
```

See [`keyboard.bounds()`](https://e2e.com/docs/reference/mobile#keyboard-bounds).
