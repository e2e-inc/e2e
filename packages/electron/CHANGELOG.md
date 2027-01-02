# @e2e-dev/electron

## 0.2.0

### Minor Changes

- **Breaking:** Read roles, accessible names, text, and states in Electron apps the same way as `web()` and Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  A list item, `status`, or `alert` no longer takes its text as its name, and a bare `contenteditable` element is no longer a `textbox`.
  
  #### Migration
  
  ```diff
  - screen.getByRole('listitem', 'Row text')
  - screen.getByRole('textbox') // <div contenteditable>
  + screen.getByRole('listitem').filter({ hasText: 'Row text' })
  + screen.locator('[contenteditable]') // or add role="textbox" in the app
  ```

- **Breaking:** Stop painting password fields black in screenshots, and stop refusing screenshots with `POLICY_DENIED` when a field can't be covered. ([#4450](https://github.com/e2e-inc/e2e/pull/4450))
  
  Reports, `toHaveScreenshot`, MCP sessions, and images sent to your model provider now show a password field as the app draws it, usually as dots. Text snapshots still leave its value out. Electron screenshots also show embedded frames instead of black boxes.
  
  #### Migration
  
  Update the stored screenshots that show a password field with `e2e run --update-snapshots`, or mask the field yourself:
  
  ```diff
  - await expect(screen).toHaveScreenshot('sign-in.png');
  + await expect(screen).toHaveScreenshot('sign-in.png', {
  +   mask: [screen.getByLabel('Password')],
  + });
  ```
  
  Reports and `artifacts.store` now label screenshots `redaction: 'incomplete'`, so a store that keeps only `complete` artifacts skips them. See [Screenshots after a secret fill](https://e2e.com/docs/reference/security#screenshots-after-a-secret-fill).

- **Breaking:** Replace the `electron` fixture with `app`, `context`, and `screen`, and take the app in `electron({ app })`. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  #### Migration
  
  ```diff
  - engine: electron(),
  - app: { appPath: '.' },
  + engine: electron({ app: { appPath: '.' } }),
  ```
  
  ```diff
  - test('opens settings', async ({ electron }) => {
  -   await electron.launch({ launchArguments: ['--dev'] });
  -   await electron.waitForWindow(() => electron.locator('#settings').tap());
  -   await expect(electron).toHaveTitle('Settings');
  + test('opens settings', async ({ app, context, screen }) => {
  +   await app.open({ launchArguments: ['--dev'] });
  +   const settings = await context.waitForScreen(() => screen.locator('#settings').tap());
  +   await expect(settings).toHaveTitle('Settings');
    });
  ```
  
  | Removed | Use |
  | --- | --- |
  | `electron.launch(options)` | `app.open(options)` |
  | `electron.windows()` | `context.screens()` |
  | `electron.window(match)` | `context.waitForScreen(match)` |
  | `electron.activeWindow()` | the screen in `context.screens()` whose `isActive()` resolves to `true` |
  | `electron.waitForWindow(trigger)` | `context.waitForScreen(trigger)` |
  | `electron.evaluate()`, `electron.userDataDir` | `app.evaluate()`, `app.userDataDir` |
  | `electron.locator()`, `keyboard`, `mouse`, `waitForURL()` | the same names on `screen` |
  | `expect(electron).toHaveClass(locator, name)` | `expect(locator).toHaveClass(name)` |
  | `electron.waitForDownload()`, `onDialog()` | the same names on `context` |
  | `absolutePath` on a download | `path`, which is now absolute |
  
  - `launchArguments`, `env`, and `cwd` passed to `app.open()` apply to that launch only. They used to stay for the rest of the test.
  - `screen.navigate()` fails with `UNSUPPORTED_CAPABILITY`.
  
  `@e2e-dev/electron` now requires `e2e` and `@e2e-dev/core` 0.27.0 or newer. See the [Electron reference](https://e2e.com/docs/reference/electron).

- **Breaking:** Replace `momentum` with `distance` and `duration` on `swipe()` and `scrollUntilVisible()`. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  `distance` is the fraction of the container to scroll, up to `1`. `screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the center of the screen, and `scrollUntilVisible()` scrolls the element it finds into view.
  
  #### Migration
  
  ```diff
  - await screen.swipe({ direction: 'down', momentum: 'fast' });
  + await screen.swipe({ direction: 'down', distance: 1 });
  - await screen.scrollUntilVisible(row, { momentum: 'none' });
  + await screen.scrollUntilVisible(row, { distance: 0.5 });
  ```
  
  On the web, `'fast'` scrolled 1.5 viewports, so swipe twice to go further than one container. On a device, lower `duration` when you want a fling. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe).

### Patch Changes

- Speed up screenshot comparison and resizing, and install a much smaller native image library. ([#2653](https://github.com/e2e-inc/e2e/pull/2653))

- Add `app.logs` and `app.errors` to read console output and uncaught errors on web and Electron, and `screen.logs` and `screen.errors` for one tab or window. ([#2113](https://github.com/e2e-inc/e2e/pull/2113))
  
  ```ts
  const logs = app.logs.watch();
  await screen.getByRole('button', 'Place order').tap();
  await expect(screen.getByText('Order placed')).toBeVisible();
  
  expect(await app.errors.snapshot()).toEqual([]);
  expect((await logs.snapshot()).filter((entry) => entry.level === 'error')).toEqual([]);
  ```
  
  `subscribe(listener)` calls back for each entry as it arrives. On Electron, the logs include the main process. A kept trace also saves them, redacted, as [log files](https://e2e.com/docs/reference/config#app-log-files). See [`app.logs`](https://e2e.com/docs/reference/app#logs).

- Fix `check()` and `uncheck()` on `electron()` reading a native checkbox the page removed during the click. When the page puts a new box in its place, the action now reads the box the locator finds: it passes when that box shows the wanted state, and fails with `ACTION_FAILED` when it does not. When the page replaces the box after the action read it unchanged, the error now says the control was replaced, as on `web()`, not that the node went away. ([#4764](https://github.com/e2e-inc/e2e/pull/4764))

- Fix `screen.close()` on Electron skipping the window's `close` event. The app's close handler now runs, and a window that the handler keeps open, for example by hiding it, stays open. ([#4746](https://github.com/e2e-inc/e2e/pull/4746))

- Fix clicks and key presses failing when they close their own window. Input and screenshots on a crashed window now fail with `APP_NOT_OPEN` instead of passing or timing out. ([#3063](https://github.com/e2e-inc/e2e/pull/3063))

- Fix `Cannot find module 'devtools-protocol/types/protocol-mapping.js'` when you type-check with `skipLibCheck: false`. ([#3968](https://github.com/e2e-inc/e2e/pull/3968))

- Fix `context.waitForDownload()` waiting for its whole timeout when a download is cancelled or the server answers with an error, and failing on very long file names. ([#4637](https://github.com/e2e-inc/e2e/pull/4637))

- Fix `dragTo` on Electron so it drops on the target, as the web engine does, when the target must be scrolled into view, moves as the drag starts, or is re-rendered when the source is pressed. Before, it reported success without a drop or failed naming the source. ([#4744](https://github.com/e2e-inc/e2e/pull/4744))

- Fix `Escape` not cancelling an HTML drag that `screen.mouse` holds. The page now gets `dragend` and no `keydown`, and `up` drops nothing, as on web. ([#4707](https://github.com/e2e-inc/e2e/pull/4707))

- Fix `screen.evaluate()` and `app.evaluate()` returning `{}` for a class instance. A value with `toJSON()` returns its result, and a `Map`, `Set`, `Error`, or DOM element fails with `INVALID_ARGUMENT`. Errors keep their full message. ([#4706](https://github.com/e2e-inc/e2e/pull/4706))

- Fix `screen` on Electron binding to a `WebContentsView` of a window when the view loads before the window's own page. `app.open()` now waits for the window's page. ([#4768](https://github.com/e2e-inc/e2e/pull/4768))

- Fix form actions in Electron apps to behave as on the web: ([#2514](https://github.com/e2e-inc/e2e/pull/2514))
  
  - `fill()`, `check()`, and `selectOption()` work through a `<label>` and on custom elements.
  - `check()` leaves a box alone when it reaches the wanted state while waiting, and fails when the app puts it back.
  - `setInputFiles()` accepts folders. A file from memory has no disk path in the app.
  - `selectOption()` matches labels with nonbreaking spaces and refuses disabled options.
  - `fill()` refuses a non-numeric value on a range input.
  - `pressSequentially()` types at the end of a prefilled field.
  - Actions work in forms with fields named after DOM properties, such as `parentElement`.

- Keep the right edge of a page in a `fullPage` or `clip` screenshot of an Electron window that shows a scrollbar. The window's scrollbars are hidden while the page is captured, so the image is as wide as the window and no longer cuts off the width of the scrollbar. ([#4758](https://github.com/e2e-inc/e2e/pull/4758))

- Fix actions on Electron passing on a `WebContentsView` that the app hid or took out of its window, and on an element or a `tapAt()` point that another view of the window covers. Such actions now fail with `ACTION_FAILED`, and the hidden view's page reads as hidden. ([#4771](https://github.com/e2e-inc/e2e/pull/4771))

- Speed up locators, actions, and assertions in Electron apps, and stop hidden Linux windows from stalling mouse moves. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))

- Fix opening and closing Electron apps: ([#3514](https://github.com/e2e-inc/e2e/pull/3514))
  
  - `app.open()` waits until the first window is ready for input, and fails with `APP_NOT_OPEN` when no page can load.
  - It starts the app again after the app quit by itself.
  - An app that opens a dialog at startup, relaunches itself, or ignores quit no longer hangs the test or stays running.
  - `APP_NOT_OPEN` quotes the error the main script threw.
  - `app.open({ restart: true })` keeps the cookies and storage the app just saved.

- Allow agent steps, screenshots, and video on local `file:` pages outside the app's directory. ([#4448](https://github.com/e2e-inc/e2e/pull/4448))

- Add `app.menu` to read and click the macOS menu bar, and `{ native: true }` to send a key through the system. ([#2732](https://github.com/e2e-inc/e2e/pull/2732))
  
  ```ts
  await app.menu.click(['File', 'Save']);
  await screen.keyboard.press('Meta+s', { native: true });
  ```
  
  Both need macOS Accessibility permission. See the [Electron reference](https://e2e.com/docs/reference/electron).

- Fix `screen.mouse` dropping nothing when one `move` carries an HTML drag onto a drop zone. `up` now drops there, as on web. ([#4707](https://github.com/e2e-inc/e2e/pull/4707))

- Fix mouse input reporting pointer pressure 0 while a button is held. `screen.mouse`, `click()`, `tap()`, and other mouse gestures now report pressure 0.5 while pressed, as on web, so drawing surfaces that check pressure see the stroke. ([#4707](https://github.com/e2e-inc/e2e/pull/4707))

- Fix `screen.mouse` ignoring arguments it does not support. `move(x, y, { steps })` moved in one step and `down({ clickCount: 2 })` sent a single press. These calls now fail with `INVALID_ARGUMENT`, as do `down` and `up` options other than `button`. ([#4707](https://github.com/e2e-inc/e2e/pull/4707))

- Fix `not.toBeVisible()`, `toBeHidden()`, and `toHaveCount(0)` passing when an Electron app has no open window. They now fail with `APP_NOT_OPEN`. ([#4638](https://github.com/e2e-inc/e2e/pull/4638))

- Fix `screen.tapAt()`, `screen.doubleTapAt()`, and an agent's point actions on `electron()` missing a cross-origin iframe right after `screen.reload()` or a navigation while the step passed. ([#4765](https://github.com/e2e-inc/e2e/pull/4765))

- Fix `app.open()` on Electron returning at once while an app that put off its quit, for example to clean up first, is still quitting. It now waits for the app to exit and launches it again. ([#4752](https://github.com/e2e-inc/e2e/pull/4752))

- Fix `screen.screenshot()` and `toHaveScreenshot()` on Electron leaving out the `WebContentsView`s that a window draws over the shown part of its page. ([#4771](https://github.com/e2e-inc/e2e/pull/4771))

- Fix taps, hovers, drags, and swipes in Electron apps that landed on the wrong element or scrolled the wrong distance, such as in a clipped container, under a sticky header, or in a zoomed window. ([#4693](https://github.com/e2e-inc/e2e/pull/4693))

- Fix `getByText()` on `electron()` matching an svg icon by its `<title>` as visible text. The match is now the hidden `<title>`, as on `web()`, so `toBeVisible()` fails and `tap()` no longer clicks the icon. `getByText(text, { visible: true })` now matches nothing when the innermost match is hidden, as on `web()`. ([#4754](https://github.com/e2e-inc/e2e/pull/4754))

- Add `electron({ touchscreen: true })` to send taps, long presses, drags, and swipes as touch input. ([#2909](https://github.com/e2e-inc/e2e/pull/2909))
  
  ```ts
  targets: [{ name: 'electron', engine: electron({ app: { appPath: '.' }, touchscreen: true }) }],
  ```
  
  `click()`, `hover()`, and `screen.mouse` stay mouse input. See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).

- Fix a terminal Ctrl+C ending a video recording early. The video now runs until `screen.stopRecording()` or the test's teardown stops it, instead of ending at the Ctrl+C or failing with `the video ... could not be finalized`. ([#4673](https://github.com/e2e-inc/e2e/pull/4673))

- Fix Electron videos and screenshots: ([#4566](https://github.com/e2e-inc/e2e/pull/4566))
  
  - Videos no longer lose their end after a still period, or shrink a window that is much larger than the first one.
  - Screenshots of a zoomed window show the whole window.
  - Screenshots draw a paused animation at its end and hide the text caret inside shadow roots.

- Fix typing and `screen.reload()` on a `<webview>` guest going to its host window. ([#4485](https://github.com/e2e-inc/e2e/pull/4485))

- Fix `EPERM` errors on Windows when the test's app data is deleted, and `app.open()` failing with a relative `TMPDIR`. ([#3650](https://github.com/e2e-inc/e2e/pull/3650))

- Add the `fullPage`, `clip`, `maskRegions`, and `scale` options to `toHaveScreenshot`. `screen.screenshot()` takes `fullPage` and `clip` too. ([#2405](https://github.com/e2e-inc/e2e/pull/2405))
  
  ```ts
  await expect(screen).toHaveScreenshot('dashboard.png', {
    fullPage: true,
    maskRegions: [{ x: 420, y: 120, width: 300, height: 180 }],
  });
  await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay.png', { scale: 'device' });
  ```
  
  `fullPage` works on web and Electron. See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).

- Fix a malformed link URL showing its username and password on the observed screen. It now shows only its scheme. ([#4738](https://github.com/e2e-inc/e2e/pull/4738))

- Fix `locator.tap({ position })` and `locator.click({ position })` tapping before an element stops moving. Both touch and mouse positioned taps now wait for movement to stop and fail with `ACTION_FAILED` if the element keeps moving until the timeout, while plain mouse clicks still do not wait. ([#3959](https://github.com/e2e-inc/e2e/pull/3959))

- Fix `screen.screenshot()` and the failure screenshot timing out on Chromium and Electron while a navigation waits for its response. They now capture the page still showing. ([#4696](https://github.com/e2e-inc/e2e/pull/4696))

- Fix `screen.tree()` listing the fallback content of an `<iframe>`, `<progress>`, or `<meter>`, which the browser never paints. ([#4757](https://github.com/e2e-inc/e2e/pull/4757))

- Updated dependencies:
  - @e2e-dev/dom@0.0.1

## 0.1.1

### Patch Changes

- [#2505](https://github.com/e2e-inc/e2e/pull/2505) [`8fcd857`](https://github.com/e2e-inc/e2e/commit/8fcd857f537cfcd098ff35d0f56803ee5f4fafdf) Thanks [@kdy1](https://github.com/kdy1)! - `app.back()` returns once the window shows the page before: the document that loaded, or for an entry of the same document (a fragment or `pushState`, at the same URL too), the navigation to it. It used to return as the navigation started, so the next step could read the page it was leaving. With no page to go back to it fails with `NOT_ACTIONABLE`, as the reference now says. When the step's timeout runs out after the window was sent back, for example while the page before is still loading, it fails with `ACTION_MAY_HAVE_COMMITTED`.

- [#2568](https://github.com/e2e-inc/e2e/pull/2568) [`1619883`](https://github.com/e2e-inc/e2e/commit/161988329ee9dca3fb7348cca503464f135f0efc) Thanks [@21prnv](https://github.com/21prnv)! - `dragTo` drops on its target when the target is not next to the source. Before, an HTML drag to a target further away started but never dropped, and the step still passed.

- [#2599](https://github.com/e2e-inc/e2e/pull/2599) [`32d8043`](https://github.com/e2e-inc/e2e/commit/32d8043efcfdc8dfabce9372c00f74218b9a3352) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `electron()` types its platform as `'electron'`, so a test typed from a config with an Electron target can narrow its fixtures on `platform`.

- [#2512](https://github.com/e2e-inc/e2e/pull/2512) [`c182e1f`](https://github.com/e2e-inc/e2e/commit/c182e1fdbe79ba620d8d51383e37835216877ced) Thanks [@kdy1](https://github.com/kdy1)! - Text behind a modal dialog is found by `getByText`, as text behind inert content already was. A scoped query reaches the controls inside a `display: contents` wrapper. Node boxes sit where the page draws them under a page zoom, and a relative link reads against the page's `<base href>`.

- [#2506](https://github.com/e2e-inc/e2e/pull/2506) [`83a6319`](https://github.com/e2e-inc/e2e/commit/83a6319ffc857487641edc9c6735431c25ff535e) Thanks [@kdy1](https://github.com/kdy1)! - `electron.window({ url })` finds a window by its URL without reading the other windows' titles, and `electron.window({ title })` reads them in the order `electron.windows()` lists them, each within the lookup's time, so one busy window no longer holds up the match after it. A lookup that finds no window lists the open windows' titles or URLs. `electron.window()` refuses a matcher with no `title` or `url`, or one that is not a string or a RegExp, as `INVALID_ARGUMENT` (a RegExp from another realm is accepted), and every `electron` call reports a bad argument as the test's own mistake. `electron.evaluate()` and `window.evaluate()` refuse an argument that is not plain JSON as `INVALID_ARGUMENT`, as the web engine's `evaluate` does, instead of passing the app a different value. Arguments that used to pass and now fail: an object property that is `undefined` (`{ id, extra: undefined }`), a `Date`, a class instance, a non-finite number such as `Infinity`, and a function. Pass `undefined` properties left out, and a `Date` as `date.toISOString()`.

## 0.1.0

### Minor Changes

- [#2552](https://github.com/e2e-inc/e2e/pull/2552) [`10ab7c9`](https://github.com/e2e-inc/e2e/commit/10ab7c970f70784b10b4f7276f5e85d3f012e4fb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Release:** First public release of the Electron engine. It is experimental: the `electron()` options, the `electron` fixture, and how the engine behaves can change in any release, so pin an exact version.

### Patch Changes

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/electron`, the Electron engine. `engine: electron()` launches an Electron app (the project's `electron` package running `app.appPath`, or a packaged app through `executablePath`) on an empty user-data directory per attempt, and reads its windows through Chromium's accessibility tree over the DevTools protocol: observation, the `screen` locators and actions, test ids, masked screenshots, the app's windows as tabs, and the `electron` fixture with `evaluate` in the main process, `windows`, `waitForWindow`, `window`, `waitForDownload`, `onDialog`, and `locator`. It records video (the shown window's screencast, encoded with an ffmpeg it downloads on the first recording when the machine has none), and supports `app.back()`, `toBeInViewport`, computed-style reads, and in-memory `setInputFiles`. It uses only the public engine contract and has no runtime dependency: it starts the app and speaks the DevTools protocol itself, the windows over a pipe that opens no port. A window that has loaded no page does not hold up the launch, and a packaged app built with the `EnableNodeCliInspectArguments` fuse off launches too, without `electron.evaluate`. The app is started with only the variables a process needs to start and draw, plus `electron({ env })`, never the run's whole environment. `electron.onDialog('accept' | 'dismiss' | handler)` answers the app's `alert` and `confirm` dialogs, as `browser.onDialog` does on the web; one no handler takes is dismissed and fails the test's next step. A window that shows a local file outside the app's directory is not observed, traced, or captured. `electron` is a required peer: the fixture's types come from it.

- [#2439](https://github.com/e2e-inc/e2e/pull/2439) [`d12ffed`](https://github.com/e2e-inc/e2e/commit/d12ffed96bb63eef96604c53e7400c1aab279467) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(electron)` asserts on the active window and retries, as `expect(browser)` does on the web: `toHaveURL`, `toHaveTitle`, and `toHaveClass(locator, cls)`, each with `.not` and `{ timeout }`. `electron.waitForURL(url)` waits for the window's URL. [Wait and assert on the window](https://e2e.com/docs/electron#wait-and-assert-on-the-window)

- [#2502](https://github.com/e2e-inc/e2e/pull/2502) [`c2e9494`](https://github.com/e2e-inc/e2e/commit/c2e9494d1713f1d0d22bb6a627350b213c1caa32) Thanks [@kdy1](https://github.com/kdy1)! - A failed download of ffmpeg for video fails with `ELECTRON_INSTALL_FAILED`, as a failed Electron download does, instead of `ENGINE_FAILURE`. A machine with no ffmpeg on its `PATH` is checked once per process, not once per recording, and an app's `package.json` that starts with a byte order mark passes the `app.appPath` check.

- [#2508](https://github.com/e2e-inc/e2e/pull/2508) [`04bfd41`](https://github.com/e2e-inc/e2e/commit/04bfd4143bdf5a4a4ec598daf175cc74ba80d5fc) Thanks [@kdy1](https://github.com/kdy1)! - A control the page hides and draws another way (a checkbox under a styled label, a switch behind a custom track, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` when both are in the document's tree (around the host of a shadow tree it is slotted into, too), a disabled `<optgroup>`, its own `aria-disabled`, or an `aria-disabled` ancestor for a role it applies to (a widget, a link, a table row), its slot's included; checked by its own state when it is indeterminate, and by `aria-checked` for a tree item or an option too; an option selected by its own state; and its value, for a roleless editor (a hidden one by its text) and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.

- [#2470](https://github.com/e2e-inc/e2e/pull/2470) [`3f81c69`](https://github.com/e2e-inc/e2e/commit/3f81c69f925b327e18188ed0f0fb4c88fbab9c48) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Runs that need the Electron binary at the same time, in one project or in projects that link to one `electron` package, now wait for one download. Each used to extract it over the other, so a run failed with `ELECTRON_INSTALL_FAILED` or went on with a half-written binary.
  
  A run whose `ELECTRON_OVERRIDE_DIST_PATH` points back to the package's own `dist` also waits for extraction to finish and can recover an interrupted download.

- [#2500](https://github.com/e2e-inc/e2e/pull/2500) [`8b379eb`](https://github.com/e2e-inc/e2e/commit/8b379ebacae60754aea7e0bb67ddb00e0c1b088e) Thanks [@kdy1](https://github.com/kdy1)! - A failed `app.open()` says why it failed instead of `TEST_TIMEOUT`: the launch keeps a moment of the operation's time to ask the app and end it. A launch whose window loaded just as the wait ran out still sets the app up. On macOS the engine starts the app with `-ApplePersistenceIgnoreState YES`, so an app the engine killed in an earlier test no longer stalls its next launch behind a "reopen windows?" alert. A launch failure quotes a stderr line over 500 characters by its length only, a dialog handler from one attempt never answers the next one's dialogs, and an attempt ends cleanly when its user-data directory cannot be removed.

- [#2406](https://github.com/e2e-inc/e2e/pull/2406) [`36683ed`](https://github.com/e2e-inc/e2e/commit/36683edb31e75a9668244d4dc230bd11d72b2a82) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The `electron` fixture covers what a real app's suite needs beside `screen`:
  
  - `electron.launch({ launchArguments, env, cwd })` launches the app with arguments, environment variables, and a working directory of one test (`electron({ cwd })` sets the directory for every test), and `electron.userDataDir` is there before the launch, so a test can put data in it first. [Per-test arguments](https://e2e.com/docs/electron#launch-with-per-test-arguments)
  - `electron.keyboard` and `electron.mouse` send input to the active window, wherever its focus is: `await electron.keyboard.press('Escape')`. [Keyboard and mouse](https://e2e.com/docs/electron#keyboard-and-mouse)
  - `electron.activeWindow()` returns the window `screen` reads, and a window has `evaluate(fn, arg)`, which runs in its page, and `reload()`. [Run code in a window](https://e2e.com/docs/electron#run-code-in-a-window)
  
  Fixes:
  
  - A button drawn as an icon font's glyph and text, such as `<button><i class="fa fa-search"></i> Scan</button>`, is named `Scan`, as on the web. The glyph was part of its name, so `getByRole('button', 'Scan')` found nothing.
  - `getByText` on text in a container such as a toolbar, inside elements the accessibility tree leaves out, taps the text. It tapped the middle of the container, which could miss the element that handles the click.
  - A step that starts while the active window closes, such as a sign-in popup that closes itself, reads the window active after it instead of failing with `APP_NOT_OPEN`.
  - `locator.focus()` succeeds when the element hands focus to a part of itself, as a grid row does to its editor. It failed with `ACTION_FAILED`.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `electron.evaluate` types the `electron` module its function receives with the project's own `electron` package, a required peer, in place of `any`.

- [#2503](https://github.com/e2e-inc/e2e/pull/2503) [`4fb6cef`](https://github.com/e2e-inc/e2e/commit/4fb6cefd2294d838ed67437011f24171fdd0e905) Thanks [@kdy1](https://github.com/kdy1)! - A video recording ends in its close time when ffmpeg stops reading frames, a window never answers the start of its screencast, or the app's main process is too busy to answer the end of it; each used to hold the end of the test for good. A recording whose ffmpeg fails before it writes any video fails with `ENGINE_FAILURE` and leaves no empty file, and a capture of a window that loaded a page outside the app's directory while it was taken is dropped.

- [#2504](https://github.com/e2e-inc/e2e/pull/2504) [`c04c8e1`](https://github.com/e2e-inc/e2e/commit/c04c8e1bb16a2f9a1ce6aeed224e36e8c37de318) Thanks [@kdy1](https://github.com/kdy1)! - `electron.waitForWindow()` and `electron.waitForDownload()` count their trigger's time in their timeout, as `browser.waitForPopup()` and `browser.waitForDownload()` do: a trigger that hangs fails the wait at its timeout, and a window or download that arrives after it is not taken. A wait whose step is cancelled ends as `CANCELLED` at once, runs no trigger when cancelled before it starts, and shows no window it opened. A download wait also ends in its time while the app's main process is too busy to answer. A download the engine saves is numbered around a file of that name the app wrote in the downloads folder itself, rather than replacing it.

- [#2408](https://github.com/e2e-inc/e2e/pull/2408) [`727071e`](https://github.com/e2e-inc/e2e/commit/727071ea3e063208cf60033b6358134c68d80f6f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows, `electron({ executablePath })` must name the app's `.exe`. A shortcut, a script, a folder, a path without `.exe`, or the launcher a Squirrel installer leaves beside the app now fails the config check and `e2e doctor`, with the file to name instead.

- [#2412](https://github.com/e2e-inc/e2e/pull/2412) [`5a2adf1`](https://github.com/e2e-inc/e2e/commit/5a2adf15f23715044959de5f37263f21c157eb0b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows and Linux, screenshots and video of a window the app showed and then hid with `hide()` work. A screenshot used to wait out the whole timeout, and a recording wrote no video. The engine now starts every window with `backgroundThrottling` off.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.
