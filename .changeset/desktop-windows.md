---
'@e2e-dev/desktop': patch
'@e2e-dev/desktop-win32-x64': patch
---

Add experimental Windows x64 support to `@e2e-dev/desktop` via UI Automation and `@e2e-dev/desktop-win32-x64`.

```ts
targets: [{ name: 'win', engine: desktop(), app: { appPath: 'build/App.exe' } }]
```

Point `app.appPath` at an `.exe` or `app.bundleId` at an installed executable name. `desktop()` now reports its platform as `macos` or `windows` based on the host OS, and maps `ControlOrMeta` to Control and `Meta` to the Windows key on Windows. See [Desktop](https://e2e.com/docs/desktop).
