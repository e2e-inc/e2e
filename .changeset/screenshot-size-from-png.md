---
'@e2e-dev/core': minor
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

**Breaking:** e2e reads a screenshot's size from the PNG an engine returns, so `ObservationPixels` drops `width` and `height`, and `readPngSize` is gone from `@e2e-dev/core/engine`. An engine sets `scale` when it knows the ratio, such as a display's scale factor, or `logicalWidth`, the logical width the image spans, which defaults to the viewport's width. Bytes without a readable PNG header fail the observation with `ENGINE_FAILURE`.
