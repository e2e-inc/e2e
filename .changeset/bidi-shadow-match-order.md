---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target orders the combined matches of a selector list (`span, li`) and of `internal:or=` as `@e2e-dev/web` does: an open shadow root's elements come right after its host's light subtree, before the host's next sibling. They came after every element outside shadow roots, so `nth=` over such matches could pick another element than on `@e2e-dev/web`.
