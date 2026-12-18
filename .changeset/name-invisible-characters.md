---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Fix `toHaveAccessibleName` and `toHaveText` failing on text that holds a soft hyphen or a zero-width space, such as `Datenschutz&shy;erklärung`.

Web names no longer carry these characters, and text matchers drop them from both sides, as Playwright does. A `RegExp` that expects the hidden character in a name or in text no longer matches. A recording made from a page with such a name can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
