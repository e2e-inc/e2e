---
'@e2e-dev/mobile': patch
---

On iOS and Android, measure the soft keyboard with `screen.keyboard.bounds()` and check clearance with `screen.aboveKeyboard(locator)`.

```ts
const reply = screen.getByTestId('latest-reply');
await expect(screen.aboveKeyboard(reply)).toBeVisible();
```

See [`aboveKeyboard()`](https://e2e.com/docs/reference/mobile#abovekeyboard) and [`keyboard.bounds()`](https://e2e.com/docs/reference/mobile#keyboard-bounds).
