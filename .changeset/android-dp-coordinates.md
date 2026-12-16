---
'@e2e-dev/mobile': minor
---

**Breaking:** Change Android coordinates in `mobile()` from physical pixels to density-independent pixels (dp) by default, matching points on iOS, for element boxes, `screen.viewport()`, screenshot `clip` rectangles, points, `context.unstable_raw`, and `unstable_deviceSession()`.

#### Migration

Pass `coordinates: 'px'` to keep physical pixels, as Revyl Android and daemons older than agent-device 0.21.47 need. To adopt dp instead, convert hard-coded Android points and `clip` rectangles to dp by dividing by the display density (for example, 2.625 on a 420 dpi device), regenerate Android `toHaveScreenshot` baselines with `e2e run --update-snapshots`, and re-record Android agent steps that tap or swipe at a point.

```diff
  targets: [{
    name: 'android',
-   engine: mobile({ platform: 'android' }),
+   engine: mobile({ platform: 'android', coordinates: 'px' }),
  }]
```

- **Custom `DeviceProvider`**: remove `coordinateUnit` and `coordinateDensity` from `lease.client` (`DeviceClientConfig` and startup now reject them on iOS and Android) and set `mobile({ platform: 'android', coordinates: 'px' })` instead. Built-in providers set neither key.
