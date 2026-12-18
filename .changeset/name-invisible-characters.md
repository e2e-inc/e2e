---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
'@e2e-dev/mobile': patch
---

Fix `toHaveAccessibleName` and `toHaveText` failing on text that holds a soft hyphen or a zero-width space, such as `Datenschutz&shy;erklärung`.

Web names no longer carry these characters, and text matchers drop them from both sides, as Playwright does. Test ids, classes, attributes, placeholders, form values, and titles keep them, so `getByTestId`, `toHaveClass`, `toHaveAttribute`, and `toHaveValue` match as before. A `RegExp` passed to `toHaveAccessibleName`, `toHaveText`, or `toContainText` that expects the hidden character no longer matches. A recording made from a page with such a name can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
