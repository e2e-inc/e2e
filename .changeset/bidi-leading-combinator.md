---
'@e2e-dev/bidi': patch
---

`browser.locator` on a `bidi()` target reads a selector part that starts with a CSS combinator from the matches of the part before, as `@e2e-dev/web` does: `x-host >> > .inside` finds the host's direct children, its open shadow root's included. It failed with `INVALID_LOCATOR`.
