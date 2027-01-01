---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
---

Add lean ad-hoc `e2e mcp` sessions, an `activate` session tool, and `engine.options` JSON option hints.

- Ad-hoc `open_session { engine }` sessions now default to `testLines: false`, returning a shorter opening summary, omitting `locate` and `test_lines`, and skipping per-action test-line locator probes.
- Add `EngineScreens.foreground` (`screens.foreground: true` on `@e2e-dev/desktop`, `@e2e-dev/web`, and `@e2e-dev/electron`), `EngineScreens.focus({ id, foreground: true })`, and the `activate` session tool to bring the active window and its app to the front without closing the session.
- Translate engine factory option hints (such as `desktop({ attach: true })` and `desktop({ maxDepth })`) in ad-hoc session error messages into JSON patches for your existing `engine.options` (or `--engine options` in CLI sessions).

#### Migration

If an ad-hoc `open_session { engine }` workflow calls `locate` or `test_lines`, pass `testLines: true` (or open a session backed by `e2e.config.ts`, where `testLines` remains `true` by default):

```diff
  open_session {
    engine: { package: "@e2e-dev/desktop", options: { app: { bundleId: "com.apple.TextEdit" } } },
+   testLines: true,
  }
```

See [MCP server reference](https://e2e.com/docs/reference/mcp#activate).
