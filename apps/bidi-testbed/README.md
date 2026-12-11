# @e2e-dev/bidi-testbed

Standalone test web app and comprehensive e2e suite for testing `@e2e-dev/bidi` on Chromium and Firefox.

## Run the web app

```bash
pnpm --filter @e2e-dev/bidi-testbed app
```

The server listens on `http://127.0.0.1:4281` (override with `PORT`) and starts a second cross-origin listener on `http://127.0.0.1:4282` (override with `CROSS_PORT`) for cross-origin iframe tests.

## Run the test suite

Build the workspace packages first (`pnpm run build`), then run:

```bash
# Default target (Chromium via chromium-bidi)
pnpm --filter @e2e-dev/bidi-testbed test

# Firefox (native WebDriver BiDi)
pnpm --filter @e2e-dev/bidi-testbed test:firefox

# Both Chromium and Firefox in one run
pnpm --filter @e2e-dev/bidi-testbed test:all

# Headed mode
pnpm --filter @e2e-dev/bidi-testbed test:headed

# Agentic suite (requires AI_GATEWAY_API_KEY)
AI_GATEWAY_API_KEY=... pnpm --filter @e2e-dev/bidi-testbed test:agent
```

## Pages and BiDi surfaces covered

| Path | Surface |
| --- | --- |
| `/` | Navigation hub linking every test page |
| `/navigation` | `goto` (`load` / `domcontentloaded`), `reload`, `back`, `forward`, `url`, `title`, `waitForURL`, `toHaveURL`, `toHaveTitle`, `toHaveClass`, `evaluate` |
| `/login`, `/dashboard`, `/cookies` | `cookies`, `setCookies`, `clearCookies`, `HttpOnly` + `localStorage` session save/restore, `context.create()` multi-user isolation |
| `/controls` | Inputs, secrets, checkboxes, switches, radios, `<select>`, delayed enabled, disclosure, tabs, locators, `focus`/`blur`, `setInputFiles` (direct & file chooser) |
| `/interactions` | `tap`, `doubleTap`, `secondaryTap`, multi-tap, modifiers, `hover`, `longPress`, pointer & HTML5 drag-and-drop, viewport point actions, `scrollIntoView`, `scrollTo`, `swipe`, `mouse.wheel`, `toBeInViewport` |
| `/keyboard` | `locator.press`, `context.keyboard` (`press`/`down`/`up`/`type`), `screen.keyboard`, `contenteditable` |
| `/frames` | Same-origin iframe, nested iframe, cross-origin iframe (`frameLocator`), Open Shadow DOM, `aria-disabled` shadow host |
| `/tabs` | `context.screens()`, `newScreen()`, `waitForScreen()`, popup lifecycle, background-tab actions, `window.opener` & `localStorage` sync |
| `/dialogs` | `onDialog` (`accept`, `dismiss`, custom), `alert`, `confirm`, `prompt`, chained & delayed dialogs, `beforeunload` |
| `/visual` | `setViewport` breakpoints, viewport/full-page/clipped screenshots, password masking (main document & iframe), console & network error events |
