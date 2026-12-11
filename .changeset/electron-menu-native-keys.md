---
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

Add macOS native menu bar access (`context.menu`) and native key events (`context.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`.

```ts
const items = await context.menu.items();
await context.menu.click(['File', 'Save']);
await context.keyboard.press('Meta+s', { native: true });
```

`context.menu.click()` invokes menu items with menus closed and the app in the background; `{ native: true }` delivers keys to menu accelerators and `before-input-event`. Powered by the desktop native driver (`@e2e-dev/desktop-darwin-arm64` / `x64`) and requires macOS Accessibility permission.
