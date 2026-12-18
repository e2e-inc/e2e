---
'@e2e-dev/mobile': patch
---

Add `screen.keyboard.bounds()` to measure the soft keyboard and `screen.aboveKeyboard(locator)` to check that a control fits above it on iOS and Android.

```ts
const reply = screen.getByTestId('latest-reply');
await expect(screen.aboveKeyboard(reply)).toBeVisible();
```

See [`aboveKeyboard()`](https://e2e.com/docs/reference/mobile#abovekeyboard) and [`keyboard.bounds()`](https://e2e.com/docs/reference/mobile#keyboard-bounds).
