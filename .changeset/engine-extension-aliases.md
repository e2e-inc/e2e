---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Remove `EngineExtension.aliases` and its `Aliases` type parameter, so `EngineExtension` takes `<Context, Metadata, ScreenMembers, Windowed, AppType>`. `screen` now returns the `ScreenMembers` it declares and is required once one of them is, so an engine can't type a screen member it never adds. A member named like a core screen member, such as mobile's `keyboard` with `dismiss()`, only narrows that member's type and needs no `screen`.

`extend()` returning anything but a plain object of `context`, `metadata`, `screen`, and `agentTools` now fails with `ENGINE_FAILURE`, a hidden or symbol key included, and so does a `screen` that returns anything but a plain object, such as a class instance. `EngineContextAliases`, `EngineAliasesOf`, and `DeprecatedContextAlias` are no longer exported.

A `context` or `screen` member named `then` now fails with `INVALID_CONFIG`, since `await launch()` would call it. `screen` members are added on an engine without `screens` too, to its one screen. Symbol-keyed `context` and `screen` members are copied too.

#### Migration

```diff
- type MyExtension = EngineExtension<MyMembers, MyMetadata, { device: MyMembers }, {}, true>;
+ type MyExtension = EngineExtension<MyMembers, MyMetadata, {}, true>;

  extend: (step, screen) => ({
    context: members,
    metadata,
-   aliases: { device: members },
  }),
```
