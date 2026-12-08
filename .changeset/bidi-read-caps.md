---
'@e2e-dev/bidi': patch
---

The bidi engine gives each frame's document 3 seconds to read and the tab's document 15 seconds, as the web engine does. A frame that does not answer in time is left out and the observation is marked truncated, so one stalled frame (an ad, a tracker) no longer takes the whole observation's time.
