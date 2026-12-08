---
'@e2e-dev/bidi': patch
---

`fill` on a month or week input on Firefox, which reads them as text fields, sets the value with `input` and `change` events, as on Chromium; it fired `input` only. `fill` and `selectOption` fire real events on a page that redefined `window.Event`, where they failed with `Event is not a constructor`.
