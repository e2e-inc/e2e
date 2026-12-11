---
'@e2e-dev/mobile': minor
---

**Breaking:** Change `videoTouches` default on `mobile()` from `true` to `false` so recorded videos no longer render touch indicators unless opted in.

Drawing touch overlays ran during stop for every recorded attempt (including discarded `retain-on-failure` videos) and could exceed `cleanupTimeout`.

#### Migration

To restore touch indicators on agent-device recordings, enable `videoTouches` explicitly (device-provider recordings are unaffected):

```diff
  mobile({
    platform: 'ios',
+   videoTouches: true,
  })
```
