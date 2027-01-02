---
'@e2e-dev/mobile-experimental': patch
---

Fix `screen.scrollTo('top')` and `screen.scrollTo('bottom')` silently failing to scroll when a tall header or bottom bar (such as in landscape mode) covers the start of the drag.
