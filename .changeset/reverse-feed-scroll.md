---
'@e2e-dev/web': patch
---

Fix `screen.scrollUntilVisible()` and viewport swipes taking a step of the viewport's size, and skipping entries, in a `flex-direction: column-reverse` or `row-reverse` scroll container that rests at its starting edge.
