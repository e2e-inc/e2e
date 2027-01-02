---
'@e2e-dev/mobile-experimental': patch
---

Fix four Android accessibility tree extraction issues: normalize localized non-ASCII digits on range controls (`SeekBar`), expose a `Spinner`'s selected child text as its value, preserve `content-desc` when it is a node's only text, and propagate disabled state from disabled non-clickable buttons and focusable touchable containers to their labels.
