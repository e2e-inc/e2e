---
'@e2e-dev/mobile': minor
---

**Breaking:** Add Amazon Vega OS TVs to the mobile engine, which widens the `MobilePlatform` and `RemoteKey` types.

`mobile({ platform: 'vega' })` drives an app on the Vega Virtual Device or a connected TV, through the separately installed `@agent-device/vega` plugin. Screenshots, video, scrolling, deep links, and app data resets are not available there. See [Vega OS](https://e2e.com/docs/mobile#vega-os).

`context.pressRemote()` and the `tv_remote` tool now take `channel-up` and `channel-down`, on Android TV and Vega OS.

#### Migration

Code that lists every platform or remote key needs the new members:

```diff
- const labels: Record<MobilePlatform, string> = { ios: 'iOS', android: 'Android' };
+ const labels: Record<MobilePlatform, string> = { ios: 'iOS', android: 'Android', vega: 'Vega OS' };
```
