---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Add `{ fullPage, clip }` options to `app.screenshot()` and `expect(screen).toHaveScreenshot()`.

```ts
await app.screenshot('checkout', { fullPage: true });
await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
```

`clip` works on any engine that captures PNG screenshots; `fullPage` is supported on `@e2e-dev/web` and `@e2e-dev/electron` (with full-page password masking) and throws `UNSUPPORTED_CAPABILITY` on other engines. Locator `toHaveScreenshot` does not accept either option.

For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports the viewport offset in full-page pixels.
