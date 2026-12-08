---
'@e2e-dev/bidi': patch
---

A `bidi()` attempt that reconnects through a provider's `reconnectEndpoint` keeps the events the new connection sends while the session's state is set up again. A page request the restored route intercept held then was dropped, so no route saw it and the request hung.
