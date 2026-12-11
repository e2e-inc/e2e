---
'@e2e-dev/mobile': minor
---

**Breaking:** on Android, element boxes, `context.viewport()` (rounded to whole dp), screenshot `clip` rectangles, and points passed to taps and swipes now default to density-independent pixels (dp) instead of physical pixels, matching points on iOS. The client from `context.unstable_raw` and `unstable_deviceSession()` uses dp too. Android dp mode needs an agent-device daemon of 0.21.47 or newer, including remote and provider daemons.

On a point request, the agent-device daemon reads the device's display density itself (over adb for local emulators, connected devices, and Limrun, and through Appium for BrowserStack and TestMu AI). If that read fails, or on a device or provider that reports no display density (such as Revyl Android), element boxes, `context.viewport()`, and observation pixel scale stay in physical pixels, and actions that send a point fail with `UNSUPPORTED_CAPABILITY` before sending input: `tapAt`, `doubleTapAt`, `swipe({ from, to })`, `locator.tap({ position })`, `locator.swipe()`, `scrollTo`, and fallback keyboard-dismiss drags. Setting `coordinates` on `platform: 'ios'` fails to type-check and throws `INVALID_CONFIG` at run time.

To migrate an Android suite:

- Set `mobile({ platform: 'android', coordinates: 'px' })` to keep physical pixels on Revyl Android (which reports no display density), on any other device or provider where reading display density fails, on daemons older than agent-device 0.21.47, or while updating an existing pixel-based suite.
- On devices that report display density, convert hard-coded Android coordinates to dp numbers for `locator.tap({ position })`, `app.screenshot({ clip })`, and `toHaveScreenshot({ clip })` (which take finite numbers only), and to dp or percentages for `screen.tapAt`, `screen.doubleTapAt`, and `screen.swipe({ from, to })`.
- On Android devices that report a display density other than 1, stored `toHaveScreenshot` baselines change size because e2e now saves full-screen baselines at the screenshot's size divided by the display density, rounded to whole pixels (for example, 411x914 instead of 1080x2400). Those assertions fail until you run `e2e run --update-snapshots`, unless the target sets `coordinates: 'px'`. Baselines on density-1 devices and on devices that report no density keep their physical-pixel size. Also re-record Android agent steps that tap or swipe at a point.
