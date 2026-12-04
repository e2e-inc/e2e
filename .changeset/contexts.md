---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

**Breaking:** `screen` and `app` now stay on the first screen for the whole test: the first tab on the web, the first window on Electron and the desktop. They used to follow the active tab or window. A test that opens a popup or a second window with `browser.waitForPopup()`, `tab.activate()`, `electron.waitForWindow()`, `window.activate()`, or `desktop.waitForWindow()` and then reads it through `screen` still compiles. It now reads the first screen and fails on a locator it cannot find. Take the new screen from the new `context` fixture:

```ts
// Before: `screen` followed the popup.
test('pays in the popup', async ({ app, screen, browser }) => {
  await app.open('/cart');
  await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
  await screen.getByRole('button', 'Confirm').tap();
});

// After: the popup is a screen of its own.
test('pays in the popup', async ({ app, screen, context }) => {
  await app.open('/cart');
  const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
  await popup.getByRole('button', 'Confirm').tap();
});
```

`context.waitForScreen()` does not make the new screen active. The agent and the engine fixtures (`browser`, `electron`, `desktop`) still act on the active tab or window, so call `popup.activate()` before an `agent.act` that works in the popup. On the desktop, `screen` no longer reads a dialog that opens in a window of its own: pick it from `context.screens()`. `context` is now a built-in fixture name. A `test.extend()` fixture called `context` no longer typechecks with a type of its own, so rename it, and an engine can no longer contribute a fixture of that name.

The `context` fixture is one isolated client of the app, holding its `name`, `target`, `app`, `screen`, and `agent`. A test's `app`, `screen`, and `agent` are the ones of its `context`.

A screen is a tab on the web, a window on Electron and the desktop, and the app on a phone. On web, bidi, Electron, and desktop targets, `context.screens({ title })` lists the open screens and `context.waitForScreen(() => trigger)` returns the one a step opens. Each screen has the whole `screen` API plus `title()`, `isClosed()`, `activate()`, and `close()`, and is driven in the background without becoming the active one. Web and bidi add `context.newScreen()` and `url()`, `goto()`, `locator()`, and `evaluate()` on each screen. Electron adds `url()`, `locator()`, and `evaluate()`.

`screen.keyboard.type()` and `screen.keyboard.press()` send keys to whatever has focus on that screen, on every engine. On the desktop the window comes to the front first, since macOS sends keys to the front window. On mobile, `screen.keyboard.dismiss()` hides the on-screen keyboard.

`context.create({ name, session })` adds a second user to a test on web, bidi, and Electron targets: a second browser or app process on the same target, with its own `app`, `screen`, and `agent`. The report lists its steps, video, and agent recordings under `name`. It closes with the test, or earlier with `close()`. `session` names a saved session, which the test lists in the new `sessions` test option so that its setup test runs first. Electron saves no sessions. Desktop and mobile targets, and a web target on `connect.reconnectEndpoint` or a provider with `scope: 'attempt'`, fail with `UNSUPPORTED_CAPABILITY`.

For engine authors: everything here is optional and `spiVersion` stays `1`. `screens: { list, activate, close, open? }` declares the `screens` capability, and each call then names its screen in `OperationContext.screen`: an id `list` returned, or `FIRST_SCREEN`. `members: { context?, screen? }` adds members to `context` and to each `screen` in place of a new fixture, and `sibling()` returns a fresh handle that `context.create()` hosts a second context on. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.27.0 or later.
