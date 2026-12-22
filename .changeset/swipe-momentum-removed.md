---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Remove the `momentum` option from `screen.swipe()`, `locator.swipe()`, and `scrollUntilVisible()`, along with the `Momentum` type. Use `distance` to set what fraction of the container to scroll and `duration` to set each touch drag in milliseconds. Swipes default to `distance: 0.5` and `duration: 400`. For `scrollUntilVisible()`, the default duration is `800` ms and the default distance is `0.75` on web and Electron without touch emulation and `0.65` elsewhere.

On web and mobile, `screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the screen's center. Mobile and touch emulation use one or more touch drags. Wheel swipes send one event and ignore `duration`.

#### Migration

Replace `momentum` with `distance`. On the web, `'fast'` scrolled `1.5` viewports and `'slow'` scrolled `0.75`. Since `distance` caps at `1`, swipe twice on the web to move further than one container. On a device, screen swipes previously ignored `momentum`, and locator swipes scrolled `0.8` of the element for `'fast'` and `0.25` for `'slow'`. Lower `duration` on a device when you want a fling.

```diff
  // Web
- await screen.swipe({ direction: 'down', momentum: 'fast' });
+ await screen.swipe({ direction: 'down', distance: 1 });
  // Device
- await list.swipe({ direction: 'down', momentum: 'fast' });
+ await list.swipe({ direction: 'down', distance: 0.8 });
- await screen.scrollUntilVisible(row, { momentum: 'none' });
+ await screen.scrollUntilVisible(row, { distance: 0.5 });
```

For engine authors, `SwipeAction` replaces `momentum` with `durationMs` and optional `distance`. When `distance` is absent, choose a scroll step that leaves part of the previous view visible. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe) and [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).
