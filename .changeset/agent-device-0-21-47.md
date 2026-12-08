---
'@e2e-dev/mobile': patch
'@e2e-dev/e2b': patch
'@e2e-dev/limrun': patch
'@e2e-dev/revyl': patch
'@e2e-dev/testmu': patch
---

Bump agent-device, `@agent-device/revyl`, and `@agent-device/testmu` to 0.21.47. `@e2e-dev/e2b`, `@e2e-dev/limrun`, `@e2e-dev/revyl`, and `@e2e-dev/testmu` match their agent-device to the engine's, so they now need `@e2e-dev/mobile` 0.14.0 or newer, the first release that runs 0.21.47.

On an iOS simulator, taps now go through a touchscreen contact with no XCTest fallback. A tap whose receiver agent-device cannot confirm is `NODE_STALE` and retried after a fresh observation, one whose outcome is unknown is `ACTION_MAY_HAVE_COMMITTED`, and one the simulator cannot send is `ENGINE_FAILURE`, not `UNSUPPORTED_CAPABILITY`. `device.openApp(app, { launchArguments })` without `relaunch` now restarts an app already running on an iOS simulator so the arguments apply.
