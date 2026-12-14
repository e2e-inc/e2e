---
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
---

**Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. On web, read `app.baseUrl` from `WebApp`.

`app.open()` activates an open first tab without changing its URL. Use `screen.navigate('/')` to go home. `app.open({ restart: true })` replaces all tabs in the same browser context. `app.close()` closes every tab and keeps the browser context. Replace `app.open(path)`, `context.goto(path)`, and `screen.goto(path)` with `screen.navigate(path)`. Move `keyboard`, `mouse`, `url()`, `title()`, `evaluate()`, `waitForURL()`, `reload()`, `back()`, and `forward()` from `context` to `screen`. Replace the removed `expect(context)` matchers `toHaveURL`, `toHaveTitle`, and `toHaveClass` with `expect(screen)` to check that screen's tab.

For browser assertions, let `expect(screen)` infer its return type. The web engine no longer exports `BrowserExpectation`.

#### Migration

```diff
- test('lists drafts', async ({ context }) => {
-   await context.goto('/drafts');
+ test('lists drafts', async ({ screen }) => {
+   await screen.navigate('/drafts');
  });
```

- `screen.navigate(url, { timeout })` and the initial `app.open()` wait for `DOMContentLoaded`. Use locator assertions for readiness. On web, use `screen.navigate(url, { waitUntil: 'load' })` to keep the default wait of the removed `browser.goto()`. Web also supports `'networkidle'`.
- Open the app before calling `context.newScreen(url?)`. Call `navigate()` and `back()` on the tab you want. The `screen` fixture stays on the first tab.
- `FrameScreen` now extends `ScreenScope`. Use the parent screen for navigation and input.
- Use `path` in place of the removed `absolutePath` on web downloads from `waitForDownload()` and `waitForDownloads()`.
- On web, `launch(engine, { options })` accepts `WebLaunchOptions` to override `viewport`, `locale`, and `timezoneId` for one context. Use `prepare(web())` to share a browser across launches.

`screen.title()` reads only the selected tab. If the renderer does not answer before the action timeout, the read fails with `ACTION_FAILED`.
