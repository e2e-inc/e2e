---
'@e2e-dev/bidi': patch
---

A tap, hover, long press, or drag on a node waits as `@e2e-dev/web`'s does: until the node's box holds still across two frames and no animation of it or above it is about to start, and is still enabled after those frames, and, when a try finds it covered or out of view, it scrolls the node to the viewport's bottom edge, centre, then top edge in turn, so a sticky header no longer covers it on every try. The point is in whole pixels inside the node's box (a 1-pixel box at a half pixel is reached), measured against the document's viewport rather than `innerWidth`, through scaled and rotated iframes, and for a `display: contents` element from its content. `scrollIntoView` waits for the box to hold still too. One page call answers each try, where there were about seven.
