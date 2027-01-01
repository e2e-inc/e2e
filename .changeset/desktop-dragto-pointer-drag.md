---
'@e2e-dev/desktop': patch
---

Add `dragTo` on locators and coordinate drags when `desktop({ physicalInput: true })` is enabled.

```ts
// e2e.config.ts
targets: [{ name: 'mac', engine: desktop({ physicalInput: true, app: { appPath: 'build/MyApp.app' } }) }];

// tests/board.e2e.ts
await screen.getByText('Card A').dragTo(screen.getByRole('region', 'Done'));
```

Drags reuse the `screen.mouse` pointer pipeline and attempt to release the mouse button if cancelled or timed out; if posting the release fails, it fails with `ACTION_FAILED` and keeps the button tracked so test-end cleanup or `screen.mouse.up()` can retry releasing it. See [Desktop](https://e2e.com/docs/desktop).
