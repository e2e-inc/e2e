---
'@e2e-dev/mobile': minor
---

**Breaking:** Remove `mobileTools()`, `tvTools()`, and `foldTools()` from `@e2e-dev/mobile/tools` in favor of the `tools` option of `mobile()`.

The engine now offers `open_app`, `alert`, `tv_remote`, and `fold` to the built-in agents on its targets, each bound to the device of its own context, so they work with two devices open and on an engine hosted through `@e2e-dev/remote`.

#### Migration

Name the packs on each engine (`'device'`, `'tv'`, `'fold'`) and drop them from the agent's `tools`:

```diff
- import { mobileTools, tvTools } from '@e2e-dev/mobile/tools';
-
- const iphone = mobile({ platform: 'ios', app });
- const tv = mobile({ platform: 'android', device: 'Television_1080p', app });
+ const iphone = mobile({ platform: 'ios', app, tools: ['device'] });
+ const tv = mobile({ platform: 'android', device: 'Television_1080p', app, tools: ['device', 'tv'] });

  agents: {
    default: {
      model,
-     tools: { ...mobileTools(iphone, tv), ...tvTools(tv), seedCart },
+     tools: { seedCart },
    },
  },
```

`unstable_deviceSession()` stays on `@e2e-dev/mobile/tools`. See [Agent tools](https://e2e.com/docs/reference/mobile#agent-tools).
