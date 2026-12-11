---
'@e2e-dev/mobile': minor
---

**Breaking:** Change Android coordinates in `mobile()` from physical pixels to density-independent pixels (dp) by default.

Element boxes, `context.viewport()`, screenshot `clip` rectangles, points, `context.unstable_raw`, and `unstable_deviceSession()` now use dp on Android, matching points on iOS. Pass `coordinates: 'px'` to `mobile({ platform: 'android' })` to keep physical pixels instead.

#### Migration

Keep physical pixels on Revyl Android, on daemons older than agent-device 0.21.47, or while updating an existing suite:

```diff
  targets: [{
    name: 'android',
-   engine: mobile({ platform: 'android' }),
+   engine: mobile({ platform: 'android', coordinates: 'px' }),
  }]
```

To adopt dp on Android targets:

- Convert hard-coded Android points (`screen.tapAt`, `screen.doubleTapAt`, `screen.swipe({ from, to })`, `locator.tap({ position })`) and `clip` rectangles to dp.
- Regenerate stored Android `toHaveScreenshot` baselines with `e2e run --update-snapshots`.
- Re-record Android agent steps that tap or swipe at a point.

See [coordinates](https://e2e.com/docs/reference/mobile#coordinates).
