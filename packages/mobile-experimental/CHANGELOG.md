# @e2e-dev/mobile-experimental

## 0.1.0

### Minor Changes

- **Breaking:** Remove raw driver fields that e2e never read from `context.unstable_raw.driver`: the `forScreenshot` option and the `hiddenSecure`, `warnings`, and `captureMs` results of `snapshot()`, `waitedMs` and `frames` of `settle()`, `pid` of `foregroundApp()` and `openApp()`, and `version` and `system` of `listApps()` and `installApp()`. ([#5005](https://github.com/e2e-inc/e2e/pull/5005))
  
  #### Migration
  
  `snapshot()` now answers `{ ok: false }` when it gets `forScreenshot`, so leave the option out. Time a call yourself if you read `captureMs` or `waitedMs`:
  
  ```diff
    const { driver } = context.unstable_raw;
  - const shown = await driver.snapshot({ interactiveOnly: false, forScreenshot: true }, call);
  + const shown = await driver.snapshot({ interactiveOnly: false }, call);
  ```

- **Breaking:** Report busy mobile devices with `DEVICE_BUSY` instead of `ENGINE_FAILURE` (explicit per-launch `device` overrides and intra-run worker reservations keep `UNSUPPORTED_CAPABILITY`). ([#5014](https://github.com/e2e-inc/e2e/pull/5014))
  
  #### Migration
  
  Update error checks that matched `ENGINE_FAILURE` for busy devices to match `DEVICE_BUSY`:
  
  ```diff
  - if (error.code === 'ENGINE_FAILURE' && /already in use|owned by|held by|drives the device/i.test(error.message)) {
  + if (error.code === 'DEVICE_BUSY') {
      retryLater();
    }
  ```

- **Release:** Add `@e2e-dev/mobile-experimental`, an experimental iOS and Android engine that drives local devices without a separate daemon. For most projects, keep using `@e2e-dev/mobile`. ([#4274](https://github.com/e2e-inc/e2e/pull/4274))
  
  Its API can change in any release, so pin an exact version. See [the README](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#readme) for what it supports.

### Patch Changes

- Reduce memory used while `apksim` screens settle, and avoid allocating a new read buffer for every Android request. ([#4824](https://github.com/e2e-inc/e2e/pull/4824))

- Fix what a run leaves behind on a physical Android device. `context.setAirplaneMode()` puts back whether Wi-Fi stays on in airplane mode, `context.setLocation()` no longer risks leaving a mocked location on the phone when its cleanup has to be retried, and `app.close()` leaves the work profile's copy of the app running. `context.setOrientation()` is also faster. ([#4816](https://github.com/e2e-inc/e2e/pull/4816))

- Speed up `app.install()` on Android when the same APK is already installed, which no longer transfers and installs it again. The app is still stopped and keeps its data, and `reinstall: true` always installs. ([#4930](https://github.com/e2e-inc/e2e/pull/4930))

- Fix `app.install()` on Android 17 reopening a running app on its old screen after an update, which could replace the next `app.open()`. The app is now stopped before it is updated. ([#5016](https://github.com/e2e-inc/e2e/pull/5016))

- Bound concurrent accessibility tree fetches and cancel remaining pending requests when an Android app stops answering. ([#4827](https://github.com/e2e-inc/e2e/pull/4827))

- Fix a plugged-in Android phone locking itself during a slow step, which failed the test with `LOCATOR_NOT_FOUND` on the lock screen. The phone gets its own "Stay awake" setting back when the session ends, also after a killed run. Listing connected Android devices takes about half the time. ([#4903](https://github.com/e2e-inc/e2e/pull/4903))

- Fix taps, swipes, and drags failing on Android after a run was killed in the middle of a `longPress`, `swipe`, or `dragTo`, and end such a gesture right away when its step times out or is cancelled, without clicking or dropping. ([#4992](https://github.com/e2e-inc/e2e/pull/4992))

- Fix Android videos that ended too early when the screen was still, or too late when it changed right before the end. They now last as long as the recording, so the step times in `trace.md` are in the video. `videoTouches: true` no longer leaves "Show taps" on after a killed run. ([#4928](https://github.com/e2e-inc/e2e/pull/4928))

- Add clipboard (`context.clipboard()`, `context.setClipboard()`), `context.shake()`, and launch-time `context.setLocale()` support on `apksim:` devices. ([#4889](https://github.com/e2e-inc/e2e/pull/4889))

- Fix an app crash on an `apksim:` device being reported only as no app running in the instance. The error now says that the app crashed, with the signal or exception and the path of apksim's crash report. ([#4668](https://github.com/e2e-inc/e2e/pull/4668))

- Fix `screen.keyboard.dismiss()` on `apksim:` devices moving focus to another control. The focused field now keeps its focus. ([#4936](https://github.com/e2e-inc/e2e/pull/4936))

- Fix `dragTo` not reordering list rows and lists coasting after a scroll step on `apksim:` devices. ([#4865](https://github.com/e2e-inc/e2e/pull/4865))
  
  Taps on a screen that never stops animating are also faster in apps the engine opened.

- Speed up `app.isInstalled()`, `app.install()`, and the first `app.open()` of a session on `apksim:` devices. ([#4916](https://github.com/e2e-inc/e2e/pull/4916))

- Fix `fill()` failing on `apksim:` devices, often with "another app came to the front". ([#4788](https://github.com/e2e-inc/e2e/pull/4788))

- Fix `fill()` on `apksim:` devices when another field earlier in the tree holds focus or when using `keyDelayMs` on a formatted field that shows a value such as `$0.00` after clearing. ([#4899](https://github.com/e2e-inc/e2e/pull/4899))

- Speed up targeted actions like `tap()` and post-action settle waits on resting `apksim:` screens in apps opened by the session. ([#4879](https://github.com/e2e-inc/e2e/pull/4879))

- Speed up cold `app.open()` launches on `apksim:` devices. ([#4904](https://github.com/e2e-inc/e2e/pull/4904))

- Add `hover()` support on `apksim:` devices in apps opened by the session. ([#4895](https://github.com/e2e-inc/e2e/pull/4895))

- Clear shared app storage (`sdcard/Android/data` and `sdcard/Android/media`) on `context.storage.clear()` for `apksim:` devices, list every directory other users can write in with one `chmod go-w` hint, and warn in `doctor` when a running `apksim:` app was started without the e2e helper. ([#4902](https://github.com/e2e-inc/e2e/pull/4902))

- Fix `multiTap` on `apksim:` devices sending only some of its taps when the timeout is too short. It now fails before the first tap. ([#4878](https://github.com/e2e-inc/e2e/pull/4878))
  
  `press('Backspace')` also now fails when no text field has focus, and a popup that reaches past the screen edge no longer slows each screen read by 1 second.

- Fix `openApp` dropping a deep link on `apksim:` devices when the app was first opened with the same link. ([#4873](https://github.com/e2e-inc/e2e/pull/4873))
  
  Opening an app right after installing it is faster, and relaunching or closing an app that hangs no longer uses up the whole timeout.

- Wait briefly for an app's first visible content before a cold `app.open()` returns on `apksim:` devices. ([#4897](https://github.com/e2e-inc/e2e/pull/4897))
  
  Immediate snapshots and settle checks after a cold launch no longer see an empty wrapper screen before React Native or app views mount.

- Fix `launchArguments` on `apksim:` devices rejecting object-form 64-bit integers and string arrays, as well as `--el`, `--ed`, `--esn`, `--eu`, `--ecn`, and array/ArrayList intent extra flags. ([#4906](https://github.com/e2e-inc/e2e/pull/4906))

- Unpack native libraries on `apksim:` without group or world write permissions, remove staging directories left by interrupted runs, and name the host ABI when `app.install()` fails with `INSTALL_FAILED_NO_MATCHING_ABIS`. ([#4913](https://github.com/e2e-inc/e2e/pull/4913))

- Mute host audio output for headless `apksim:` runs, matching headless Android emulators. ([#4938](https://github.com/e2e-inc/e2e/pull/4938))

- Fix `app.open()` on `apksim:` devices succeeding when its timeout ran out while waiting for the first screen to show content. It now fails with a timeout. ([#4921](https://github.com/e2e-inc/e2e/pull/4921))

- Fix `setOrientation()` on `apksim:` devices returning before the app finished laying out for the new orientation. ([#4867](https://github.com/e2e-inc/e2e/pull/4867))
  
  Reads and taps right after it could use positions or text from before the turn.

- Fix `screen.keyboard.type()` on `apksim:` devices dropping characters when typing into auto-advancing code-entry (OTP) boxes. ([#4909](https://github.com/e2e-inc/e2e/pull/4909))

- Support saved app state (`context.storage.get()`, `context.storage.set()`, and `session:` persistence) on `apksim:` devices. ([#4918](https://github.com/e2e-inc/e2e/pull/4918))

- Fix React Native `testID`s, roles, headings, hints, and checked or selected state missing on `apksim:` devices, and rows scrolled out of a list counting as visible. ([#4668](https://github.com/e2e-inc/e2e/pull/4668))
  
  The engine now reads an app it opens there the way it does on a device. A screen with a WebView crashes the app on apksim since this change, because apksim has no WebView for an app started this way.

- Fix `fill()` refusing `sensitive` text and password fields with `UNSUPPORTED_CAPABILITY` on `apksim:` devices, and failing on text longer than a field's `maxLength`. ([#4668](https://github.com/e2e-inc/e2e/pull/4668))
  
  A fill now sets the text inside the app, where apksim logs nothing. A field that refuses text set that way still gets it typed through apksim, which can write it to its crash report. `sensitive` text and password fields never go that way.

- Fix screen reads on `apksim:` devices returning an incomplete screen while the app is updating its UI. ([#4901](https://github.com/e2e-inc/e2e/pull/4901))

- Fix times shifted by the time zone of your machine in Android's date and time dialogs on `apksim:` devices. The app now runs in UTC there, which is the only zone apksim gives its Java side. ([#4668](https://github.com/e2e-inc/e2e/pull/4668))

- Speed up `screen.keyboard.type()` on `apksim:` devices by removing a redundant readback wait of up to 1 second, and return immediately on empty text. ([#4868](https://github.com/e2e-inc/e2e/pull/4868))

- Fix `apksim:` errors that only said the app ended. They now say when apksim could not start the app, when the app stopped responding (ANR), or when it crashed without a crash report. ([#4884](https://github.com/e2e-inc/e2e/pull/4884))

- Fix ADB device-list parsing for wireless debugging serials containing spaces and preserve the full `no permissions` state with a USB permissions hint in `e2e doctor`. ([#4955](https://github.com/e2e-inc/e2e/pull/4955))

- Fix Android session startup skipping UiAutomation conflict retries when the first server launch takes longer than 2 seconds. ([#4942](https://github.com/e2e-inc/e2e/pull/4942))

- Fix a tap, swipe, or fill right after `context.setAppearance()` acting while the screen is still redrawing. ([#4871](https://github.com/e2e-inc/e2e/pull/4871))

- Settle Android's night-mode redraw/crossfade before returning from `context.setAppearance()` (skipping the settle when the requested mode is already active) so immediate screenshots and reads do not capture stale or mid-crossfade frames. ([#5040](https://github.com/e2e-inc/e2e/pull/5040))

- Point Android `AppleLanguages` and `AppleLocale` launch-argument errors at `context.setLocale()`, and omit the language advice for non-locale Apple arguments. ([#4935](https://github.com/e2e-inc/e2e/pull/4935))

- Fix `screen.back()` on Android firing before the previous action's screen transition finishes. ([#4831](https://github.com/e2e-inc/e2e/pull/4831))

- Fix `app.open()` on Android returning while the app still shows a blank screen, such as on a relaunch after `context.setLocale()`. It now waits up to 3 seconds for the first content, and fails if the screen cannot be read at all. ([#4945](https://github.com/e2e-inc/e2e/pull/4945))

- Prefer booted phones and tablets over booted TVs when `device` is not set and more devices are booted than the run needs. In CI, ambiguous extra booted devices still fail with `INVALID_CONFIG`. ([#4874](https://github.com/e2e-inc/e2e/pull/4874))

- Fix `e2e doctor` passing broken Android virtual devices (missing directory, missing `config.ini`, missing system image, or mismatched CPU architecture) and add boot hints for missing system images, unsupported architectures, and duplicate AVD launches. ([#4941](https://github.com/e2e-inc/e2e/pull/4941))

- Speed up `check()` and `uncheck()` on Android phones and emulators when the control takes a moment to update. ([#4891](https://github.com/e2e-inc/e2e/pull/4891))

- Fix Chrome pages vanishing from the screen 5 seconds after Chrome returns to the front, and web checkboxes and switches reporting no checked state, on Android emulators whose system image is not a Play Store one. ([#4982](https://github.com/e2e-inc/e2e/pull/4982))

- Project Android Chrome `roleDescription` values (`disclosure triangle`, landmarks, `alert dialog`, `status`, `tabpanel`, `treeitem`, `toolbar`) and Android widget classes (`CompoundButton`, `RatingBar`, `LinearLayoutCompat`, `AlertDialog`) to standard ARIA roles. ([#4961](https://github.com/e2e-inc/e2e/pull/4961))

- Preserve Android Keystore keys during `context.storage.clear()` on debuggable apps (`run-as`) and rooted devices (`su 0`) by wiping `/data/user`, `/data/user_de`, and external app directories plus resetting permissions instead of calling `pm clear`, falling back to `pm clear` when neither is available. ([#5008](https://github.com/e2e-inc/e2e/pull/5008))

- Bound Android session teardown to a single 8-second cleanup budget so a hung device cannot stall cleanup and cause the next test to fail with `ENGINE_FAILURE` while the device is still busy. ([#4973](https://github.com/e2e-inc/e2e/pull/4973))

- Fix Android emulator `setLocation()`, `shake()`, `fold()`, and `setBiometrics()` failing when `$HOME` differs from the environment that started the emulator, and allow AVD names starting with `KO`. ([#4927](https://github.com/e2e-inc/e2e/pull/4927))

- Speed up `screen.scrollUntilVisible()` and `locator.scrollUntilVisible()` on Android lists that reuse rows while scrolling. ([#4888](https://github.com/e2e-inc/e2e/pull/4888))

- Pass `--dump-priority CRITICAL` to `dumpsys input_method` during Android `keyboard.dismiss()` checks so Android 12+ skips dumping the client app and IME service state, speeding up no-op `keyboard.dismiss()` by 9-31x. ([#5037](https://github.com/e2e-inc/e2e/pull/5037))

- Improve `e2e doctor` for Android: warn when emulator hardware acceleration is unavailable, fail when the emulator for a stopped virtual device is not installed or a device does not report its API level, and reject directories, App Bundles, and unreadable or non-ZIP files in `app.appPath`. ([#4860](https://github.com/e2e-inc/e2e/pull/4860))

- Allow Android 14+ sessions (whose virtual display mirror tracks past quiet frames) to query `settle()` during the final portion of a transition window even when `limitMs <= quietMs`, saving ~100 ms per back-to-back screen action when transitions finish early. ([#5019](https://github.com/e2e-inc/e2e/pull/5019))

- Fix Android `launchArguments` with empty string values failing the launch or corrupting the arguments after them. ([#4915](https://github.com/e2e-inc/e2e/pull/4915))

- Improve Android emulator boot reliability, diagnostics, and automatic selection. ([#4840](https://github.com/e2e-inc/e2e/pull/4840))
  
  - Retry transient ADB disconnects while waiting for an emulator to boot instead of terminating it.
  - Keep emulator boot logs on crash or timeout and include their tail lines and acceleration or disk-space hints in the error.
  - Read the Android version from stopped AVDs so automatic selection picks the newest API level first, and support `path.rel` AVD paths.
  - Treat `CI=false` and `CI=0` as non-headless when booting emulators.

- Reject `fill()` when an app reverts to old text that happens to contain the requested text as a substring, and paste literal `\t` characters during `type()` / `pressSequentially()` instead of sending `KEYCODE_TAB` and moving focus to the next field. ([#5001](https://github.com/e2e-inc/e2e/pull/5001))

- Fix `getByRole('link')` and `getByRole('heading')` missing links inside headings in Android Chrome and WebViews (`roleDescription: "heading link"` / `"heading 2 link visited"`). ([#4953](https://github.com/e2e-inc/e2e/pull/4953))

- Fix the Android `Back`, `Home`, and `Recents` buttons appearing as app content in landscape and when the Pixel launcher draws the navigation bar. ([#5020](https://github.com/e2e-inc/e2e/pull/5020))

- Fix `app.install()` on Android silently succeeding when the APK contains a different package than the configured `app.bundleId` and an older copy of `app.bundleId` is already installed. ([#4943](https://github.com/e2e-inc/e2e/pull/4943))

- Fix `app.install()` on Android emulators and devices to reject App Bundles, non-APK archives, and corrupt files with `INVALID_ARGUMENT` before uninstalling on `reinstall: true`. ([#4863](https://github.com/e2e-inc/e2e/pull/4863))
  
  Also add actionable hints for common Android install failures including ABI mismatch, missing splits, unsupported SDK version, insufficient storage, missing signing certificates, and damaged APKs.

- Treat Android 14+'s `com.android.intentresolver` share sheet as a system prompt window so it does not replace the app under test as the foreground app. ([#4957](https://github.com/e2e-inc/e2e/pull/4957))

- Speed up `screen.keyboard.type()` and key-based `fill()` on Android text fields with a large maximum length, release screenshot bitmaps promptly, and avoid blocking scroll events while settling on older Android versions. ([#4825](https://github.com/e2e-inc/e2e/pull/4825))

- Improve Android `keyboard.dismiss()` reliability: send a second Back when an autocomplete suggestion popup consumed the first Back and `dumpsys input_method` confirms the IME is still shown, and wait briefly for late-autofocusing fields on newly pushed screens. ([#5002](https://github.com/e2e-inc/e2e/pull/5002))

- Fix `screen.scrollTo('top')` and `screen.scrollTo('bottom')` silently failing to scroll when a tall header or bottom bar (such as in landscape mode) covers the start of the drag. ([#4911](https://github.com/e2e-inc/e2e/pull/4911))

- Report a nonexistent Android device serial or AVD passed to `mobile({ device })` as `ConfigurationError` (`INVALID_CONFIG`, matching iOS) instead of `INVALID_ARGUMENT`. ([#4998](https://github.com/e2e-inc/e2e/pull/4998))

- Fix `screen.scrollTo()` and directional `screen.swipe()` on Android dismissing an open dialog or dropdown popup. ([#4896](https://github.com/e2e-inc/e2e/pull/4896))

- Wait out Android System UI's 700 ms heads-up notification touch-swallow window on `doubleTap` / `multiTap` (matching single `tap`). ([#4967](https://github.com/e2e-inc/e2e/pull/4967))

- Refuse off-screen Android `tapAt`, `multiTap`, `longPress`, and `hover` coordinates in the native driver before sending any touch, refreshing display dimensions first so rotated screens are handled accurately. ([#4964](https://github.com/e2e-inc/e2e/pull/4964))

- Let Android `app.open()` succeed when the app opens another app in a task of its own as it starts, and stop suggesting a crash when the app still runs. ([#4980](https://github.com/e2e-inc/e2e/pull/4980))

- Prevent Android `context.setOrientation()` from returning mid-rotation animation by raising the settle window to 150 ms / 2 s and retrying once when an early settle observes zero frames during the pre-animation pause. ([#4990](https://github.com/e2e-inc/e2e/pull/4990))

- Recognize when an Android app's own visible task hosts a cross-package top activity (such as Settings Search, an in-task Custom Tab, or a sign-in flow) during `app.open()` instead of timing out with a misleading crash error. ([#4980](https://github.com/e2e-inc/e2e/pull/4980))

- Clear stale `USER_SET` and `USER_FIXED` permission flags on Android 13+ when `setPermission(..., 'grant')` runs (including group siblings), so apps can still prompt for related permissions after a prior `deny`. ([#4959](https://github.com/e2e-inc/e2e/pull/4959))

- Fix Android `context.setPermission()` and `app.open({ permissions })` leaving group sibling permissions granted on `deny` and `reset` (`contacts`, `location`, `motion`, `photos`, and `media-library`), without widening `grant`. ([#4880](https://github.com/e2e-inc/e2e/pull/4880))

- Read Android device model names from `ro.product.model` (preserving hyphens like `SM-G991B` that `adb devices -l` replaces with spaces) and normalize hyphens when matching configured device names. ([#4972](https://github.com/e2e-inc/e2e/pull/4972))

- Fix `getByPlaceholder()` returning duplicate ambiguous matches on wrapped inputs (such as Android Material `SearchBar` or `TextInputLayout`) by preferring the editable input node. ([#4946](https://github.com/e2e-inc/e2e/pull/4946))

- Allow `app.install(..., { reinstall: true })` to install cleanly on a fresh Android device when the app is pinned by display name and is not yet installed. ([#4977](https://github.com/e2e-inc/e2e/pull/4977))

- Fix Android taps on partially clipped controls inside nested scrollable containers (such as Chrome `overflow: auto` boxes) aiming outside the container and clicking sibling controls below it. ([#4965](https://github.com/e2e-inc/e2e/pull/4965))

- Fix vertical `scrollTo()` edge detection on Android screens with nested equal-area scroll containers where `scrollTo()` could miss the edge. ([#4900](https://github.com/e2e-inc/e2e/pull/4900))

- Fix `scrollTo()` timing out on Android lists that stretch and rebound at an edge while still reporting more content past it. ([#4893](https://github.com/e2e-inc/e2e/pull/4893))

- Fix `screen.scrollTo()` dragging inside the soft keyboard when the keyboard slides up mid-scroll (such as right after `fill()`), recomputing the swipe region above `keyboardTop` on subsequent passes. ([#4971](https://github.com/e2e-inc/e2e/pull/4971))

- Speed up `screen.scrollTo()` and directional `screen.swipe()` on Android phones and emulators when they directly follow a `screen.scrollTo()`. ([#4923](https://github.com/e2e-inc/e2e/pull/4923))

- Wait once for 250 ms of quiet on the first targeted tap after a swipe on Android so React Native `FlatList` momentum-capture latches and sub-pixel decelerating scrollers do not swallow the tap. ([#5070](https://github.com/e2e-inc/e2e/pull/5070))

- Refuse a tap on an Android control under a resting Material bottom sheet instead of reporting success while the sheet takes the touch. ([#5010](https://github.com/e2e-inc/e2e/pull/5010))

- Ignore foreign side-edge navigation bar windows (left/right 20% strips in landscape 3-button navigation) when finding a modal dialog in `screen.scrollTo()` and `screen.swipe()` so landscape dialog swipes stay inside the dialog bounds. ([#5057](https://github.com/e2e-inc/e2e/pull/5057))

- Fix `app.open()` treating an Android app that crashed without a crash dialog as still running, even when another app was opened in between. On Android 11 and later it now relaunches the app with its declared launch arguments and permissions. ([#4951](https://github.com/e2e-inc/e2e/pull/4951))
  
  Reading the screen after the open app crashed now fails with an error that names the app, instead of returning the screen behind it.

- Speed up restoring and cleaning up saved Android app state (`context.storage.set()`, `test.setup` sessions, and `launch(..., { storage })`). ([#4869](https://github.com/e2e-inc/e2e/pull/4869))

- Fix Android `context.storage` reporting misleading user-0 or non-debuggable errors when ADB disconnects while probing device access. ([#4932](https://github.com/e2e-inc/e2e/pull/4932))

- Clamp horizontal `locator.swipe()` start points outside Android's left and right System Back edge-gesture zones when gesture navigation is enabled, preventing edge-clipped carousel swipes from accidentally triggering Back. ([#4975](https://github.com/e2e-inc/e2e/pull/4975))

- Fix out-of-bounds Android `screen.swipe()` coordinates reporting the bottom gesture-strip error instead of an out-of-bounds screen error when no prior snapshot was taken. ([#4960](https://github.com/e2e-inc/e2e/pull/4960))

- Fix a native `anon_inode:sync_file` file-descriptor leak (~1 FD per rendered frame, exhausting the 32,768 FD limit after ~9 minutes of 60 fps animation) in the on-device Android server on Android 15 QPR2+ and Android 16 emulators by awaiting the frame's `SyncFence` before locking the mirror buffer with fence `-1`. ([#4995](https://github.com/e2e-inc/e2e/pull/4995))

- Allow `tap()` to meet an element whose text keeps changing its width while an edge or center stays anchored (such as a live counter) instead of failing with "never stopped moving". ([#5007](https://github.com/e2e-inc/e2e/pull/5007))

- Fix `screen.scrollTo()` and directional `screen.swipe()` dragging outside open dialogs on Android tablets with a taskbar and phones in 3-button navigation mode, where the launcher draws a bottom navigation bar window. ([#4987](https://github.com/e2e-inc/e2e/pull/4987))

- Fix four Android accessibility tree extraction issues: normalize localized non-ASCII digits on range controls (`SeekBar`), expose a `Spinner`'s selected child text as its value, preserve `content-desc` when it is a node's only text, and propagate disabled state from disabled non-clickable buttons and focusable touchable containers to their labels. ([#4999](https://github.com/e2e-inc/e2e/pull/4999))

- Fail fast with an actionable USB debugging or permissions hint when booting targets an `unauthorized` or `no permissions` Android phone instead of waiting for the full 5-minute boot timeout. ([#4944](https://github.com/e2e-inc/e2e/pull/4944))

- Report unhandled Android deep links (`unable to resolve Intent`) from `screen.navigate()` as `ACTION_FAILED` instead of `ENGINE_FAILURE`. ([#5006](https://github.com/e2e-inc/e2e/pull/5006))

- Fix `context.unlock()` on Android resolving while the lock screen still covers the app. ([#4859](https://github.com/e2e-inc/e2e/pull/4859))

- Fix visited links in Android Chrome and WebViews losing their `link` role. ([#4905](https://github.com/e2e-inc/e2e/pull/4905))

- Retry waking an asleep, unlocked Android screen during `unlock()` and `fold()` instead of polling without re-sending `WAKEUP` until timeout. ([#4976](https://github.com/e2e-inc/e2e/pull/4976))

- Prefer the associated form control over a same-named `<label>` (`group` or `text`) node when resolving `getByLabel()` inside an Android WebView/Chrome page so `getByLabel('Email').fill(...)` no longer fails with `LOCATOR_AMBIGUOUS`. ([#4981](https://github.com/e2e-inc/e2e/pull/4981))

- Fix `getByRole('heading')` missing Chrome/WebView headings on Android when `AccessibilityNodeInfo` reports `roleDescription: "heading"` without setting `isHeading()`. ([#4949](https://github.com/e2e-inc/e2e/pull/4949))

- Map Android Chrome indeterminate checkbox state descriptions (`"Partially Checked"` / `"Indeterminate"`) to `checked: 'mixed'` so `getByRole('checkbox', { checked: false })` no longer falsely matches indeterminate checkboxes. ([#5065](https://github.com/e2e-inc/e2e/pull/5065))

- Fix taps landing on the wrong element right after scrolling a web page in Android Chrome or a WebView. ([#4963](https://github.com/e2e-inc/e2e/pull/4963))
  
  `scrollIntoView()` in a web page now waits for at least 600 ms of stillness after each drag, unless `settle` is `false` or `0`.

- Fix `getByRole('combobox')` missing HTML `<select>` dropdowns in Android Chrome and WebViews. ([#4952](https://github.com/e2e-inc/e2e/pull/4952))
  
  `fill()` and `clear()` on an Android picker, including a native `Spinner`, now fail with `UNSUPPORTED_CAPABILITY` without touching the device. Tap the picker and then the option instead.

- Strip Chrome's duplicated `<value>, ` prefix from `<input type="range">` slider text on Android (such as `"40, Volume"` -> `"Volume"`) so `getByRole('slider', { name: 'Volume' })` matches by exact accessible name while `inputValue()` still returns `"40"`. ([#5062](https://github.com/e2e-inc/e2e/pull/5062))

- Say that a row is cut off at the edge of its list, and to call `scrollIntoView()` first, when too little of it shows for `tap()`. The `ACTION_FAILED` error used to call the row covered. ([#5051](https://github.com/e2e-inc/e2e/pull/5051))

- Fix `tap()` on an iOS simulator pressing another control when the target is clipped or covered in landscape, or scrolled out of a box inside a web view. It now taps the part that shows, or fails with `ACTION_FAILED` when none does. In landscape, `isVisible()` and `toBeHidden()` now read a node that a view cuts off whole as hidden, as in portrait. ([#5052](https://github.com/e2e-inc/e2e/pull/5052))

- Fix `tap()` and `fill()` on an iOS simulator in landscape pressing a keyboard key when the software keyboard covers the target. They now fail with `ACTION_FAILED`, and controls beside the keyboard can be tapped again. ([#5050](https://github.com/e2e-inc/e2e/pull/5050))

- Fix `getByRole()` missing web page elements on the iOS simulator, in Safari and in web views. ([#5046](https://github.com/e2e-inc/e2e/pull/5046))
  
  It now finds `<select>` as `combobox`, `aria-haspopup` triggers and `aria-pressed` toggles as `button` (with the `pressed` filter), open dialogs as `dialog` or `alertdialog`, `role="alert"` as `alert`, and menu items as `menuitem`. `getByRole('heading', { level })` matches the heading's level, which is no longer its value. Names of dialogs and alerts no longer end with VoiceOver words such as `web dialog`.

- Speed up `scrollTo('bottom')` and other edge scrolls on iOS, and `scrollUntilVisible()` inside an open sheet or dialog. ([#5004](https://github.com/e2e-inc/e2e/pull/5004))

- Return `INVALID_ARGUMENT` instead of `ENGINE_FAILURE` when `undefined`, a function, or a symbol is passed to mobile device methods (such as `setAppearance()`, `setOrientation()`, `fold()`, or `alert()`). ([#4970](https://github.com/e2e-inc/e2e/pull/4970))

- Keep actionable hints (such as platform-tools installation or ADB server advice) in device discovery warnings from `e2e doctor` and device selection errors. ([#4974](https://github.com/e2e-inc/e2e/pull/4974))

- Avoid duplicating the device serial in `e2e doctor` messages when the driver check detail already starts with the configured device id. ([#4985](https://github.com/e2e-inc/e2e/pull/4985))

- Fix `app.bundleId` and `app.install(path, { app })` treating a display name containing a dot (such as `"Acme Shop 2.0"` or `"Dr."`) as a bundle ID or package name. ([#4934](https://github.com/e2e-inc/e2e/pull/4934))

- Allow `locator.focus()` on editable `combobox` and `searchbox` fields while continuing to refuse non-editable picker comboboxes (such as Android `Spinner`). ([#4954](https://github.com/e2e-inc/e2e/pull/4954))

- Refuse `locator.hover()` and `locator.dragTo()` drop targets that are off screen, scrolled away, or hidden under the keyboard instead of sending blind pointer events. ([#4966](https://github.com/e2e-inc/e2e/pull/4966))

- Fix `app.linkBase` joining non-hierarchical bare schemes (such as `tel:` or `mailto:`) without inserting a leading slash. ([#4950](https://github.com/e2e-inc/e2e/pull/4950))

- Reject scheme-less `host:port` values (such as `localhost:3000` or `shop.example.com:8443`) in `app.linkBase` with `INVALID_CONFIG` instead of parsing the hostname as a URL scheme. ([#4993](https://github.com/e2e-inc/e2e/pull/4993))

- Reject `settle: null` and `transition: null` in `mobile()` config validation with `INVALID_CONFIG` instead of silently falling back to defaults. ([#4991](https://github.com/e2e-inc/e2e/pull/4991))

- Reject truncated tar archives (partial headers or missing 1024-byte EOF zero blocks) during `storage.set()` before modifying device app data. ([#4983](https://github.com/e2e-inc/e2e/pull/4983))

- Fix `locator.scrollIntoView()` stopping early when a capped scroll drag lands with only a small edge sliver of the target element visible inside its scroll container. ([#4969](https://github.com/e2e-inc/e2e/pull/4969))

- Validate `context.setAirplaneMode()`'s boolean argument up front with `INVALID_ARGUMENT` instead of forwarding invalid values to the native driver. ([#4956](https://github.com/e2e-inc/e2e/pull/4956))

- Report malformed `storage.set()` payloads as `ConfigurationError` (`SESSION_INVALID`) and wrong-app or wrong-platform payloads as `SESSION_MISMATCH` instead of `APP_NOT_OPEN` (matching `@e2e-dev/web` and the documented error contract; these failures now exit with code 2 instead of 1). ([#4984](https://github.com/e2e-inc/e2e/pull/4984))

- Record `scrollTo` edge-rest waits and post-action `settleScreen` waits under `mobile.wait.stability` in `--debug` phase timings instead of leaving them unaccounted for. ([#4986](https://github.com/e2e-inc/e2e/pull/4986))

- Fix a `device` name that two devices share, such as two `iPhone 17` simulators, failing with `UNSUPPORTED_CAPABILITY` once the run already drives one of them. The free one is used now. ([#4924](https://github.com/e2e-inc/e2e/pull/4924))
  
  Fix `scrollTo()` to an edge stopping early on a list that still creeps a point at a time after a drag, and a cancelled step waiting out a pause it had not started yet.

- Fix `scrollUntilVisible()` and `scrollIntoView()` stopping with the target still hidden behind a bar pinned over its list. They now keep scrolling until the target is clear of the bar or the list cannot move it further. ([#5011](https://github.com/e2e-inc/e2e/pull/5011))

- Fix `screen.back()` on iOS simulators passing when there is nothing to go back to. It now fails with `ACTION_FAILED` when the back swipe changes nothing, such as on a root screen or a sheet, as in `@e2e-dev/mobile`. ([#5043](https://github.com/e2e-inc/e2e/pull/5043))

- Fix `toBeHidden()` and `toHaveCount(0)` passing against the iOS Simulator home screen after the app crashes. Screen reads now report that the app is no longer running. ([#5034](https://github.com/e2e-inc/e2e/pull/5034))

- Fix `screen.keyboard.dismiss()` returning before an autofocused field brings up the keyboard on a newly opened iOS simulator screen. ([#5031](https://github.com/e2e-inc/e2e/pull/5031))

- Fix `scrollTo('left')` and `scrollTo('right')` on a horizontal iOS list. Scrolling left no longer swipes back to the previous screen, and scrolling right no longer fails with `ACTION_FAILED` when the list already rests at its end. ([#5036](https://github.com/e2e-inc/e2e/pull/5036))

- Fix `locator.press()` on iOS so pressing a key on a button or other non-field fails with `UNSUPPORTED_CAPABILITY` instead of sending the key to another field. ([#5026](https://github.com/e2e-inc/e2e/pull/5026))

- Fix `scrollIntoView()` on iOS leaving a day of an inline calendar under a bar pinned over the form. It now scrolls the form when the calendar itself has nothing more to show. ([#4997](https://github.com/e2e-inc/e2e/pull/4997))

- Fix `getByRole('heading')` counting SwiftUI section titles twice on iOS. ([#5024](https://github.com/e2e-inc/e2e/pull/5024))

- Fix `context.storage.clear()` on iOS simulators emptying preference files outside the app's containers when a symlink is present in `Library/Preferences`. ([#5066](https://github.com/e2e-inc/e2e/pull/5066))

- Speed up `context.storage.get()` and `context.storage.set()` on iOS simulators. `set()` no longer waits about 10 seconds when the simulator keychain already matches the saved state. ([#5058](https://github.com/e2e-inc/e2e/pull/5058))

- Fix `fill()`, `clear()`, and `tap()` failing with `ACTION_FAILED` ("something covers the element") on a multiline text field on iOS simulators after it was edited. ([#5042](https://github.com/e2e-inc/e2e/pull/5042))

- Use less CPU while a step waits on an iOS simulator, and read the screen slightly faster by looking up the front app's process once per read. ([#4937](https://github.com/e2e-inc/e2e/pull/4937))

- Fix `context.alert('dismiss')` on iOS simulators failing to dismiss an action sheet that has just opened. ([#5054](https://github.com/e2e-inc/e2e/pull/5054))

- Fix consecutive `tap()` calls on an iOS simulator dropping the second touch. ([#5041](https://github.com/e2e-inc/e2e/pull/5041))

- Fix iOS simulator recordings that ended early in the browser when the screen stayed still at the end. ([#5047](https://github.com/e2e-inc/e2e/pull/5047))
  
  Videos from `screen.startRecording()` and the `video` option now play until the recording stopped.

- Fix `clear()` and `fill()` failing to erase the previous value of a WebView field on the iOS 27 simulator, including when replacing a password or pasting text. ([#5032](https://github.com/e2e-inc/e2e/pull/5032))

- Reduce memory and CPU usage during iOS XCTest video downloads and landscape screen settling, and stop abandoned in-progress video recordings 30 seconds after a client disconnects. ([#4832](https://github.com/e2e-inc/e2e/pull/4832))

- Speed up reading the screen of an iPhone. The check for a notification banner, made up to once a second, takes about 20 ms instead of 80 ms. ([#4870](https://github.com/e2e-inc/e2e/pull/4870))

- Fix `context.home()` and `context.pressButton()` failing with `ACTION_FAILED` right after a tap on a physical iPhone or iPad, and `context.setOrientation()` returning there before the screen has turned. A `context.alert()`, a tap, or a `screen.viewport()` that follows a rotation no longer acts on the old orientation. ([#4798](https://github.com/e2e-inc/e2e/pull/4798))

- Speed up opening a session on a physical iPhone or iPad, most of all when its runner is already up, and keep only the five newest runner builds for each platform in `~/.e2e/ios-runner`, plus any that a device still uses. ([#5015](https://github.com/e2e-inc/e2e/pull/5015))

- Fix `context.foregroundApp()` naming the app that `app.close()` had just ended on a physical iPhone or iPad. It now fails with `APP_NOT_OPEN`, as it does on a simulator. ([#4678](https://github.com/e2e-inc/e2e/pull/4678))

- Fix `screen.navigate()` into a closed app on a physical iPhone or iPad. The app now starts with the link, so it reports the link as its initial URL instead of getting it after it started. ([#4678](https://github.com/e2e-inc/e2e/pull/4678))

- Fix `doubleTap()`, `dblclick()`, and `tap({ count })` landing one tap too few on a physical iPhone or iPad. Every tap now lands, about 120 ms after the one before, so a double tap recognizer that waits 200 ms for the second tap counts it. A count that can take longer than the call's timeout fails before the first tap and says how long, so raise `timeout` for it. ([#4678](https://github.com/e2e-inc/e2e/pull/4678))

- Fix `clear()` failing with "the field lost the focus" on a multiline React Native field on iOS, and `fill()` not checking the text that such a field took while it was empty. `app.close()` is also faster on a physical iPhone or iPad. ([#4919](https://github.com/e2e-inc/e2e/pull/4919))

- Fix `isVisible()` and `toBeVisible()` passing on a physical iPhone for rows of a UIKit table that are still off the screen. ([#4947](https://github.com/e2e-inc/e2e/pull/4947))

- Add `context.setPermission(permission, 'reset')` on a physical iPhone or iPad, so the app asks for the permission again. ([#4875](https://github.com/e2e-inc/e2e/pull/4875))
  
  ```ts
  await context.setPermission('microphone', 'reset');
  await app.open();
  ```
  
  It works for `camera`, `microphone`, `photos`, `contacts`, `calendar`, `reminders`, `location`, and `media-library`. Calls a physical device does not support, such as `grant`, `shake()`, or `setLocale()`, now fail with the reason.

- Speed up `scrollUntilVisible()` and `scrollIntoView()` on physical iPhones and iPads by dragging the list faster in each step. ([#5017](https://github.com/e2e-inc/e2e/pull/5017))

- Fix recovery when the test runner on an iPhone or iPad ends in the middle of a test. ([#4994](https://github.com/e2e-inc/e2e/pull/4994))
  
  The app that was on screen comes back, also when it is not the one the test opened. A recording that was lost with the runner now fails at once with `ENGINE_FAILURE` instead of `INVALID_ARGUMENT`, and closing the session no longer starts a new runner.

- Speed up taps after a pushed screen on physical iPhones and iPads, and hold `screen.tapAt()` and `screen.swipe({ from, to })` there until a sheet that just came in takes touches, as on iOS simulators. ([#4853](https://github.com/e2e-inc/e2e/pull/4853))

- Fix `screen.startRecording()` failing with `UNSUPPORTED_CAPABILITY` on a physical iPhone or iPad. The recording is an MP4 of the device's screen, and `video` in the config now records there too. ([#4678](https://github.com/e2e-inc/e2e/pull/4678))

- Speed up `app.install()` on a physical iPhone or iPad that already has the same build: the app is closed, as after any install, and the build is not sent again. A changed build, an app that was removed or replaced since, and `reinstall: true` still install in full. ([#4931](https://github.com/e2e-inc/e2e/pull/4931))

- Type text with spaces and capital letters faster on a physical iPhone or iPad: `fill('Grace Hopper')` into an email field takes about 0.8 s less. ([#4890](https://github.com/e2e-inc/e2e/pull/4890))
  
  Passwords and secrets are still typed one key at a time.

- Return `INVALID_ARGUMENT` instead of rejecting when non-finite numeric arguments or `NaN` timeouts are passed to the native mobile driver. ([#4819](https://github.com/e2e-inc/e2e/pull/4819))

- Fix integer overflow on Android when a view reports extreme coordinates such as `Int.MAX_VALUE` with a negative scrolled offset. ([#4805](https://github.com/e2e-inc/e2e/pull/4805))

- Fix text typed on Android losing characters in fields that pass the focus on once they are full, such as the boxes of a one-time code. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `screen.keyboard.dismiss()` on Android returning before the keyboard of a field that takes the focus by itself came up. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))
  
  The keyboard then opened after the call and took the next `screen.back()`.

- Fix `screen.keyboard.dismiss()` on Android waiting about 1.8 seconds when no keyboard is up and the screen shows a text field that nobody is in. ([#4807](https://github.com/e2e-inc/e2e/pull/4807))

- Fix `dragTo()` on Android leaving a list row one place short of the row it was dropped on. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix taps on Android taking over a second longer each while an animation that never ends is on the screen. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Speed up Android screenshots, which now take less than half the time on a screen full of photos or gradients. The PNGs hold the same pixels as before. ([#5012](https://github.com/e2e-inc/e2e/pull/5012))

- Speed up `fill()` on Android by reading the screen fewer times before the text is set. ([#4877](https://github.com/e2e-inc/e2e/pull/4877))

- Fix a step passing when an Android phone lost its USB connection in the middle of a command, such as ending an app or changing a permission. The step now fails. ([#4939](https://github.com/e2e-inc/e2e/pull/4939))

- Fix `app.open()` failing with "did not come to the front" on Android when another app, such as Settings, opened a page over the app just after it started. An app that is still running is now brought forward once more. ([#4876](https://github.com/e2e-inc/e2e/pull/4876))

- Fix `app.open()` hanging until the test timed out on Android when another app took the front back right after it, as Settings does when a link has just opened one of its pages. The app is brought forward again after two seconds. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix taps and swipes on Android starting the Home or Recents gesture when a node reaches the bottom edge of a screen with gesture navigation, which could leave a busy emulator stuck with no app in front. ([#4747](https://github.com/e2e-inc/e2e/pull/4747))
  
  A tap now lands on the part of the node above the gesture strip, and a swipe starts above it. A node that lies wholly in the strip is scrolled out of it first, and refused when nothing scrolls it. `screen.swipe({ from, to })` fails with `ACTION_FAILED` when `from` is in the strip, while `screen.tapAt()` still taps there. Needs Android 12 or later.

- Speed up Android screen snapshots on screens with many views. ([#4887](https://github.com/e2e-inc/e2e/pull/4887))

- Fix three cases of Android input reaching the wrong target. ([#4787](https://github.com/e2e-inc/e2e/pull/4787))
  
  - `tap({ count })` stops when its call is cancelled or times out. A count that can take longer than the timeout fails before the first tap, so raise `timeout` for it.
  - `fill()` fails when the focus moves to another field before the text is in. Before, the other field got the text, and the call could still succeed.
  - `context.alert()` fails when another alert takes the place of the one it was answering. Before, it could answer the new one.

- Fix `context.clipboard()` returning an empty string on an Android device locked with a PIN, a pattern, or a password, and typing text that no key types, such as emoji, emptying the clipboard there. Both now fail and say to unlock the device. Android screenshots also use less memory on the device. ([#4829](https://github.com/e2e-inc/e2e/pull/4829))

- Fix a tap on an Android notification that just came in doing nothing. Android drops touches on a notification for its first 700 ms, so the tap waits for that. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix `setOrientation()` on Android returning while the screen was still turning. ([#4797](https://github.com/e2e-inc/e2e/pull/4797))
  
  Reads right after it could miss an element or get a position off the screen, so `expect(locator).toBeVisible()` could fail.

- Fix memory growing in long Android sessions that poll locators, for example with `expect(locator).toBeVisible()`. Each located node kept the position of every view on its screen in memory, for up to 2,048 nodes. ([#4793](https://github.com/e2e-inc/e2e/pull/4793))

- Fix a brief USB disconnect of an Android phone failing the rest of the test and losing its video. A call now waits up to 5 seconds, within its own timeout, for the phone to come back. Input that may have reached the phone before the disconnect is never sent twice. A video that was recording when the phone disconnected ends there. ([#4839](https://github.com/e2e-inc/e2e/pull/4839))

- Speed up Android snapshots, retry a video stop whose interrupt never reached the recorder, and keep timeouts and cancellation working while a remote ADB host name resolves. ([#4790](https://github.com/e2e-inc/e2e/pull/4790))

- Fix missing or non-positive Android and apksim display density producing non-finite coordinates in `dp` mode. ([#4806](https://github.com/e2e-inc/e2e/pull/4806))

- Fix locators finding nothing of the app a test opened while a link has put Safari, Settings, or another app in front of it on iOS. The app stays listed as hidden elements, so `expect(locator).toHaveText()` can read what it showed as it left. A locator matches them only where the app in front has no match, `getByRole` matches none of them as it matches no hidden element, and an action on one fails with `ACTION_FAILED` and names the app. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix locators finding nothing of the app while a system alert, such as a permission prompt, covers it on an iOS simulator. The app stays listed under the alert, as on a physical iPhone, and its elements take no tap until the alert is answered. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix `screen.back()` doing nothing on iOS when it runs right after an alert was answered or while a screen is still coming in. It now waits for the back button to take a tap, as `tap()` does. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix `File name too long` when opening a session on a device with a very long ID or ADB server host name. ([#4885](https://github.com/e2e-inc/e2e/pull/4885))

- Fix fallback tap aiming returning an empty or undersized sliver when the uncovered center of a clipped element is smaller than the minimum tap size. ([#4811](https://github.com/e2e-inc/e2e/pull/4811))

- Fix calls on a closed or missing mobile session to fail with `APP_NOT_OPEN` instead of `INVALID_ARGUMENT`, matching `@e2e-dev/mobile`. ([#5013](https://github.com/e2e-inc/e2e/pull/5013))

- Update `fold()`, `pressRemote()`, `foldTools()`, `tvTools()`, and `app.command`/`app.readyUrl` migration messages to accurately describe supported devices and services config. ([#4861](https://github.com/e2e-inc/e2e/pull/4861))

- Fix `context.alert('dismiss')` failing with `ACTION_FAILED` on iOS while a confirmation dialog or an action sheet is up. A sheet that shows no cancel button is dismissed with a tap beside it, so none of its actions runs. A sheet with no cancel button and no room beside it is not dismissed: the call fails with `ACTION_FAILED` and says so. It fails too when another alert or a permission prompt takes the place of the sheet before it is dismissed, and leaves that one alone. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix mobile session disposal sometimes returning before the device session closes and temporary video files are removed. ([#4866](https://github.com/e2e-inc/e2e/pull/4866))

- Fix mobile session cleanup stopping after the first failed app clear instead of scrubbing remaining dirty apps. ([#4852](https://github.com/e2e-inc/e2e/pull/4852))

- Fix integer overflow in Android gesture-strip bounds when the display height is negative or the strip inset exceeds the display height. ([#4803](https://github.com/e2e-inc/e2e/pull/4803))

- Fix locators finding nothing of the browser an app opens inside itself on a physical iPhone, such as a sign in session or `SFSafariViewController`. Its page and its Done or Cancel button are listed over the app, and a tap reaches them. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix `fill()` on an iOS simulator failing with "the field kept the text it had" for a text of one character that is the field's placeholder, such as `0` in a quantity field whose placeholder is `0`. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on an iOS simulator typing into another text field that lies over the one it was called on. Where two fields overlap, the text goes to the field that the locator found, and the fill fails when a tap does not give that field the focus. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on an iOS simulator failing when the app formats the text into the words of the field's placeholder. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))
  
  `toHaveValue()` reads that text right after the fill.

- Speed up restoring and clearing saved app state on iOS simulators for apps with several preference files. ([#4886](https://github.com/e2e-inc/e2e/pull/4886))

- Fix iOS tap aiming landing on a second overlapping scroll view when the first scroll view covers the element's center. ([#4808](https://github.com/e2e-inc/e2e/pull/4808))

- Fix taps on an iOS simulator taking up to 3 seconds each while a UIKit animation that repeats is running, and up to 400 ms longer each beside any other animation that never ends. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Speed up taps and screen reads on iOS simulators. ([#5074](https://github.com/e2e-inc/e2e/pull/5074))

- Fix a tap or drag on an iOS simulator leaving a finger down on the screen when the simulator did not take the lift in time. The lift is now sent once more. ([#4791](https://github.com/e2e-inc/e2e/pull/4791))

- Fix locators finding nothing visible of the app for a moment after a system alert was answered on a physical iPhone. A tap on a system alert and `context.alert()` return once the app is in front again. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Fix `screen.back()` on a physical iPhone or iPad leaving the outer screen when a nested navigator shows a navigation bar of its own. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `screen.keyboard.type()` of a short code on a physical iPhone going on with the runner's keys after the app closed the keyboard on one of its characters. The call now fails there and says how many characters were typed, as it does for any other text. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on a physical iPhone failing with "the field kept the text it had" and leaving a mix of the old and the new text in a field that its keyboard covers. When the focusing tap puts the caret inside the old text, `fill()` now selects what the backspaces left while the keyboard is away. Where it still cannot, the failure says to scroll the field out from under its keyboard first. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on a physical iPhone tapping beside a scroller to select the old text of a field that the scroller cuts off. The four taps went to the middle of the field, which was on whatever is next to the scroller. They now go to the part of the field that shows. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `screen.keyboard.dismiss()` on a physical iPhone or iPad failing in React Native apps with "this screen has no way to hide the keyboard", and returning before a keyboard that was still on its way up. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix typing on a physical iPhone or iPad going on after the app closed the keyboard partway through a text. `fill()` and `screen.keyboard.type()` now fail and say how many characters were typed, which they leave out for a `sensitive` text. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix typing on a physical iPhone or iPad closing the app's keyboard for a moment and losing characters, as in the boxes of a one-time code. A text of up to 20 taps is typed with the keys of the on-screen keyboard, about 0.28 s for each tap, and `fill()` selects old text of more than four characters to erase it with one key. A longer text, and one with a letter where iOS would correct it, is typed as before. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on a physical iPhone emptying a field and typing its text a second time when the app shows the text as the words of the field's placeholder, such as `john smith` in a field that formats it into its placeholder `John Smith`. The fill passed, and took a few seconds longer. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on a physical iPhone or iPad failing when the app formats the text into the words of the field's placeholder. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix a video with `videoTouches` on a physical iPhone marking every key of a `sensitive` fill, so that the marks spelled the secret. The keys of such a text are now tapped without a mark, and are left to the runner where Xcode can only tap in a way that the test log records. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix a `sensitive` fill on a physical iPhone typing the rest of its text into the next field when the app handed the focus on at a key that the runner typed. The runner now types such a text one character at a time and looks where the focus is before each, and the fill fails once another field has it. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Fix `fill()` on a physical iPhone passing with typographic quotes or a full stop in the field. iOS rewrites a straight quote and a double space when the keys on the screen type them, so a text such as `5'2"` or `3  4` is now compared with the field and typed once more by the runner when iOS changed it. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))

- Speed up `fill()` and `screen.keyboard.type()` on a physical iPhone or iPad by tapping consecutive on-screen keys 80 ms apart instead of about 280 ms. Secrets and text in password fields still go in one key at a time. ([#4794](https://github.com/e2e-inc/e2e/pull/4794))

- Record smoother video on a physical iPhone or iPad: about 11 frames a second on an iPhone 16 instead of 7. Reading the screen is also faster while `video` or `screen.startRecording()` is on. ([#4996](https://github.com/e2e-inc/e2e/pull/4996))

- Fix slow screen reads on screens with thousands of elements: on Android when many of them take taps, and on iOS while a notification banner or a sign-in browser is over the app. ([#4795](https://github.com/e2e-inc/e2e/pull/4795))

- Speed up locator and custom selector resolution on large mobile trees. ([#4821](https://github.com/e2e-inc/e2e/pull/4821))

- Fix the raw driver's `setLocation` (`context.unstable_raw`) accepting out-of-range coordinates on apksim and iOS XCTest devices. ([#4857](https://github.com/e2e-inc/e2e/pull/4857))

- Fix actions on a control that stays in place waiting out the whole `transition` every time while something else on the screen moves in a loop. The first action after the loop starts still waits once, and the next ones go out right away. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Fix actions on a control that never stops moving, such as a button that glides back and forth or a text field that is pushed up and down, failing with `the element never stopped moving`. Once it has moved steadily for a second, the action goes to where the control is heading. `doubleTap()` and `tap({ count })` with more than one tap still wait for the control to hold still. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Fix a tap or a swipe that an iOS system alert blocks failing without a word about the alert. The failure has the alert's title and says to answer it with `context.alert('dismiss')` or `context.alert('accept')`. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Speed up reading large mobile accessibility snapshots. ([#4845](https://github.com/e2e-inc/e2e/pull/4845))

- Fix locators not finding the banner of a notification on iOS. The banner is listed over the app in front, and a tap on it opens the notification. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Reduce memory and CPU usage in `mobile()` during screen observations and snapshot reads on large mobile trees. ([#4846](https://github.com/e2e-inc/e2e/pull/4846))

- Improve mobile device discovery latency so a slow simulator, emulator, or device query does not delay or starve other devices on the same platform. ([#4842](https://github.com/e2e-inc/e2e/pull/4842))

- Fix a malformed reply from an Android device using unbounded memory. ([#4833](https://github.com/e2e-inc/e2e/pull/4833))

- Fix actions on an element found by its test ID failing or timing out when the element's own text keeps changing, such as a row with a counter or a timer. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Speed up multi-match `getByTestId` locator resolution on large mobile screens. ([#4864](https://github.com/e2e-inc/e2e/pull/4864))

- Reduce memory use and CPU overhead when taking screenshots and saving or restoring session state. ([#4813](https://github.com/e2e-inc/e2e/pull/4813))

- Fix `scrollTo()` dragging until its timeout on a list whose rows change by themselves, such as rows with a timer or a pulsing dot. ([#4688](https://github.com/e2e-inc/e2e/pull/4688))

- Fix element settling treating non-finite bounds as stationary instead of out of reach. ([#4810](https://github.com/e2e-inc/e2e/pull/4810))

- Fix taps timing out with "the element never stopped moving" instead of reporting a disabled, covered, or off-screen element under a short timeout. ([#4850](https://github.com/e2e-inc/e2e/pull/4850))

- Change Android session state `adb` lookup to check `ANDROID_HOME` before `ANDROID_SDK_ROOT`, matching the native driver. ([#4843](https://github.com/e2e-inc/e2e/pull/4843))

- Fix a sideways `swipe()` on a pager starting on a carousel, or another sideways scroller, that covers its centre. ([#4742](https://github.com/e2e-inc/e2e/pull/4742))
  
  On an element that scrolls sideways itself, the swipe now starts on the largest part that no such scroller covers, so it turns a pager with a carousel inside. On any other element it starts at the centre, as before.

- Fix a locator matching the buttons of a system alert that a tap just answered on an iOS simulator. A tap on a system alert returns once the alert is gone and the app is in front again, as `context.alert()` does. ([#4682](https://github.com/e2e-inc/e2e/pull/4682))

- Reject `intent:` and `content:` in `app.linkBase`, match display names case-insensitively in `app.isInstalled()`, and validate `context.setNetwork()` and `context.setClipboard()` arguments before sending commands. ([#4820](https://github.com/e2e-inc/e2e/pull/4820))

- Fail `context.isLocked()` with `UNSUPPORTED_CAPABILITY` on Apple TV and Android TV to match `lock()` and `unlock()`. ([#4822](https://github.com/e2e-inc/e2e/pull/4822))

- Speed up fill verification on large text fields. ([#4823](https://github.com/e2e-inc/e2e/pull/4823))

- Fix extra mobile contexts releasing their device before in-flight work finishes, and make subsequent launches wait until that device is free. ([#4844](https://github.com/e2e-inc/e2e/pull/4844))

- Fix `tap()` on Android pressing a view that lies over the node and takes no click itself, such as a bottom sheet that rests over a row, and landing on the panel of an open drawer when aimed at its dimmed backdrop. The covered node is now refused as covered, and the tap on the backdrop goes beside the panel. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` on an iOS simulator landing on a scrolling panel that lies over the middle of a node, such as an open drawer over its dimmed backdrop. The tap now goes to the part of the node beside the panel. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `boundingBox()` on iOS reporting the whole frame of a node that the edge of the screen cuts off. It now reports the part that is on the screen, as on Android. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` on a checkbox whose label holds a link opening the link. The tap now goes to the box of the checkbox when it has one beside its label. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` and the other touch actions on an iOS simulator pressing what lies on top of a covered node, such as a sheet or a modal backdrop over a button, and missing a node that its parent cuts off. A covered node is now refused as covered, and a cut-off node takes the touch on the part that shows. On the home screen, a covered node still takes the tap. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `isVisible()` and `toBeHidden()` on an iOS simulator reading a node as visible when a view around it cuts it off whole, such as a box below the bottom edge of a frame that clips what is in it. Such a node now reads as hidden, except on the home screen. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` and the other touch actions on an iOS simulator refusing a node that the edge of the screen or of its list cuts off, with "is off screen" or "is covered where a tap would land". ([#4727](https://github.com/e2e-inc/e2e/pull/4727))
  
  The touch now lands on the part of the node that shows, when that part is at least 8 points wide and 8 points tall. A thinner sliver still reads as visible, and a touch on it is refused as before, with nothing sent.

- Speed up `clear()` and `fill()` over old text on a physical iPhone or iPad by selecting and deleting it in one step. A password field keeps the keyboard open while it is emptied that way. It still closes for a moment when backspaces have to erase the text, as in a field under the keyboard. ([#4862](https://github.com/e2e-inc/e2e/pull/4862))

- Fix `tap()` and the other touch actions on an iPhone or iPad pressing what lies on top of a covered node, such as a sheet, a modal backdrop or the panel of an open drawer, and missing a node that its parent cuts off. As on a simulator, a covered node is now refused as covered, a cut-off node takes the touch on the part that shows, and a node that a view cuts off whole reads as hidden. In landscape and on the home screen, a covered node still takes the tap and a node that is cut off whole still reads as visible. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` and the other touch actions on an iPhone or iPad refusing a node that the edge of the screen or of its list cuts off, with "something covers the element". The touch now lands on the part of the node that shows, when that part is at least 8 points wide and 8 points tall. A thinner sliver still reads as visible, and a touch on it is refused as off screen or as covered, with nothing sent. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` on a physical iPhone pressing a bar that SwiftUI pins over the bottom of a list with `safeAreaInset`, instead of the node under it. The tap is now refused as covered with `ACTION_FAILED`, and a node that is only partly under the bar takes the tap on the part that shows. ([#4763](https://github.com/e2e-inc/e2e/pull/4763))

- Fix `scrollUntilVisible()` on an iPhone or iPad scrolling past its target. The list coasted on after each step and moved further than its own height, so a row could go by between two reads. A swipe of 800 ms or longer now slows to a stop, as on a simulator, and the list rests where it was dragged. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` and the other touch actions on an iPhone or iPad missing the items of the system share sheet. Their frames were read from the corner of the sheet, so a tap on Copy landed above the sheet and dismissed it. The items now read where they show. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` on an iOS simulator pressing a view that accessibility does not list when it lies over the node, such as a bar that SwiftUI pins over the bottom of a list. The tap is now refused as covered, except on the home screen. ([#4727](https://github.com/e2e-inc/e2e/pull/4727))

- Fix `tap()` and the other touch actions doing nothing on an iOS control that is wider than the part that takes the touch. A compact `UIDatePicker` stretched across its row now opens its calendar on simulators and iPhones, and a SwiftUI menu `Picker` in a form now opens its menu on an iPhone. ([#4755](https://github.com/e2e-inc/e2e/pull/4755))

- Fix `launch({ overrides: { device } })` and worker setup failing when another session holds the first matching device and a second device with the same name is free. ([#5025](https://github.com/e2e-inc/e2e/pull/5025))

- Fix `screen.locator()` so an invalid selector such as `id=` fails the test with `INVALID_LOCATOR` and exit code 1. ([#5023](https://github.com/e2e-inc/e2e/pull/5023))

- Fix `context.storage.get()` and `context.storage.set()` reporting caller timeouts as cancellations. Device cleanup now waits for cancelled commands and commands that exceed the output limit to close. ([#4922](https://github.com/e2e-inc/e2e/pull/4922))

- Speed up actions and `scrollTo()` on physical iPhones, iPads, and Android phones. After a screen change, they now go ahead once the screen stops moving, as on simulators and emulators, instead of waiting out `transition`. ([#4792](https://github.com/e2e-inc/e2e/pull/4792))

- Fix `locator.tap({ position })` and `locator.click({ position })` skipping the `transition` wait after the previous action. Positioned taps now wait like a plain `tap()`, refuse controls that become hidden, keep iOS keyboard protection, and fail with `ACTION_FAILED` if the wait runs out of time. ([#3959](https://github.com/e2e-inc/e2e/pull/3959))
