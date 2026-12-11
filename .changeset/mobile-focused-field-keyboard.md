---
"@e2e-dev/mobile": patch
---

Add `device.keyboard.type(text)`, `device.keyboard.press(key)`, and `Backspace` support on iOS and Android.

```ts
await context.keyboard.type('hello');
await context.keyboard.press('Backspace');
```

Locator `press` now also taps unfocused search fields, editable combo boxes, and unclassified iOS fields (Flutter/Compose) before typing, and rejects `Backspace` with `UNSUPPORTED_CAPABILITY` on non-editable controls. Other named keys, modifiers, and leased cloud Android/Revyl iOS focused typing still fail with `UNSUPPORTED_CAPABILITY`.
