---
'@e2e-dev/bidi': patch
---

`screen.scrollTo(edge)` scrolls an app shell whose page does not scroll, as `@e2e-dev/web` does: the scroller under the viewport's centre, where it reached nothing. A `scrollTo` keeps the container it found while a located row unmounts, jumps again when content loaded at the end during the jump's frame, and says on timeout whether content kept loading.
