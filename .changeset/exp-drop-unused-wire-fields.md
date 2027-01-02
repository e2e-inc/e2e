---
'@e2e-dev/mobile-experimental': minor
---

**Breaking:** Remove raw driver fields that e2e never read from `context.unstable_raw.driver`: the `forScreenshot` option and the `hiddenSecure`, `warnings`, and `captureMs` results of `snapshot()`, `waitedMs` and `frames` of `settle()`, `pid` of `foregroundApp()` and `openApp()`, and `version` and `system` of `listApps()` and `installApp()`.

#### Migration

`snapshot()` now answers `{ ok: false }` when it gets `forScreenshot`, so leave the option out. Time a call yourself if you read `captureMs` or `waitedMs`:

```diff
  const { driver } = context.unstable_raw;
- const shown = await driver.snapshot({ interactiveOnly: false, forScreenshot: true }, call);
+ const shown = await driver.snapshot({ interactiveOnly: false }, call);
```
