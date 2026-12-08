---
'@e2e-dev/bidi': patch
---

When an agent's observation times out while reading the page, the bidi engine sends the model a masked screenshot in place of the tree, as the web engine does (`pixelFallback`). A screenshot whose masks did not hold, or of a page opened from a file, is never sent; the step fails with the timeout instead.
