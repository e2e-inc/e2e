---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Remove unused, platform-specific, and provider-recording helpers from `@e2e-dev/core/engine` and `e2e/engine`: `ProviderRecording*`, `isProviderRecording`, `stopProviderRecording`, `appleUserDefaults`, `checkLaunchArguments`, `obj`, `WithoutUndefined`, `ReadWindow`, `isRefusedLinkScheme`, `shownText`, `stepTimeout`, `isEngineHandle`, `siteOf`, `COMPUTED_STYLE_PROPERTIES`, `ENGINE_ERROR_CODES`, `KEY_MODIFIERS`, `KNOWN_LOCATOR_ACTION_KINDS`, `RETRYABLE_ENGINE_ERROR_CODES`, `JsonWorkerCheck`, `DeprecatedContextAlias`, `AgentTool`, `WebResponse`, `LaunchArguments`, `LaunchArgumentValue`, `LaunchArgumentValues`, and `ResolvedLaunchArguments`. `LaunchArgumentValues` and `ResolvedLaunchArguments` are also removed from the root `e2e` entry point.

#### Migration

Import `ProviderRecording` types from the engine package your provider targets, `LaunchArguments`/`WebResponse` from `@e2e-dev/core`, and `AgentTool` from `@e2e-dev/core/agent`. Upgrade `@e2e-dev/testmu` alongside `e2e`.

```diff
- import type { ProviderRecordContext, ProviderRecording } from 'e2e/engine';
+ import type { ProviderRecordContext, ProviderRecording } from '@e2e-dev/web';
```
