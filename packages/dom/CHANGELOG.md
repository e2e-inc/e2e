# @e2e-dev/dom

## 0.0.1

### Patch Changes

- Fix `uncheck()` passing without a click on Firefox and WebKit when a `role="checkbox"` element keeps its checked state only in `ElementInternals`, and `check()` failing on it once it was checked. ([#4772](https://github.com/e2e-inc/e2e/pull/4772))

- Share HTML drag interception across Chromium browser engines. ([#4707](https://github.com/e2e-inc/e2e/pull/4707))

- Share the video frame encoder across browser engines. ([#4673](https://github.com/e2e-inc/e2e/pull/4673))

- Speed up `:near()`, `:above()`, `:below()`, `:left-of()`, and `:right-of()` when many elements match the anchor selector. ([#5060](https://github.com/e2e-inc/e2e/pull/5060))

- Add `@e2e-dev/dom`, an internal package shared by the web and Electron engines. It has no public API, so do not install it directly. ([#2686](https://github.com/e2e-inc/e2e/pull/2686))

- Fix `boundingBox()`, positioned taps, and element screenshots in Firefox for a stroked SVG shape that is scaled or rotated around its own box with `transform-box: fill-box`, or sits in a group that is. The box was off by an amount that grew with the shape's position. ([#4769](https://github.com/e2e-inc/e2e/pull/4769))

- Reduce idle waiting CPU and full-DOM scan overhead during web locator waits, URL waits, and element actions. ([#4855](https://github.com/e2e-inc/e2e/pull/4855))

- Reduce CPU and renderer memory usage during vision observations while preserving full caret and animation masking for screenshots and visual assertions. ([#4858](https://github.com/e2e-inc/e2e/pull/4858))

- Reduce video recording memory and CPU usage during test runs without changing the 25 fps WebM output format. ([#4841](https://github.com/e2e-inc/e2e/pull/4841))

- Fix `boundingBox()` returning `null` or a cut-off box for an element in an iframe that the iframe scrolls partly or fully out of view. It now returns the element's whole box, as it does for an element below the fold of the page and as Playwright does. The agent's view and positioned actions still use the part the iframe shows. ([#4698](https://github.com/e2e-inc/e2e/pull/4698))

- Fix a malformed link URL showing its username and password on the observed screen. It now shows only its scheme. ([#4738](https://github.com/e2e-inc/e2e/pull/4738))

- Speed up `click()`, `fill()`, `press()`, `check()`, and `uncheck()` and browser context setup on Chromium by sending fewer DevTools messages. ([#4734](https://github.com/e2e-inc/e2e/pull/4734))

- Speed up secret redaction, locator resolution, mobile tree queries, and Chromium role filtering on large pages. ([#4733](https://github.com/e2e-inc/e2e/pull/4733))

- Fix `locator.tap({ position })` and `locator.click({ position })` tapping before an element stops moving. Positioned taps now wait for the element to stop moving, plus any containing frame on Chromium touch, refuse hidden elements or frames, and fail with `ACTION_FAILED` if movement continues until the timeout. ([#3959](https://github.com/e2e-inc/e2e/pull/3959))
  
  Also fix iframe scroll retries inside scaled scroll containers such as `transform: scale(1.5)` scrolling by the wrong distance.

- Fix `tap()` and other clicks on Firefox passing while a view transition waits for its update callback, although the click reached the page root and not the element. They now wait until the update callback finishes, as on Chromium and WebKit. ([#4767](https://github.com/e2e-inc/e2e/pull/4767))

- Fix `screen.tree()` listing the fallback content of an `<iframe>`, `<progress>`, or `<meter>`, which the browser never paints. ([#4757](https://github.com/e2e-inc/e2e/pull/4757))

- Fix secret fills typing into a plain text field when the app replaces a password field with it as the field takes focus. A `fill()` with a secret, or an agent's secret fill, now fails instead. ([#4476](https://github.com/e2e-inc/e2e/pull/4476))
