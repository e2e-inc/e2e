---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
'@e2e-dev/mobile': patch
---

Fix `toHaveAccessibleName` and `toHaveText` failing on text that holds a soft hyphen or a zero-width space, such as `Datenschutz&shy;erklärung`.

Web names no longer carry these characters, and text matchers drop them from both sides of a string comparison, as Playwright does. A `RegExp` given to `toHaveText` or `toContainText` reads the text with them, as before. Test ids, classes, attributes, placeholders, form values, and titles keep them, so `getByTestId`, `toHaveClass`, `toHaveAttribute`, and `toHaveValue` match as before. A `RegExp` passed to `toHaveAccessibleName` that expects the hidden character no longer matches, since the name no longer holds it. Replay reads names the same way: a recorded step now also finds a control whose name differs from the recorded one only by these characters, and a recording whose stored name holds one can miss, so record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
