---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Replace `@napi-rs/image` and `pixelmatch` with `@swc/anyfiles-image` for faster, smaller screenshot processing.

Screenshot comparison matches `pixelmatch` 8 pixel-for-pixel while running 2.3-4.8x faster, diff drawing ~5x faster, encoding 17-28% faster, and shrinking native bindings from 14-28 MB to 0.8-1.6 MB unpacked. Missing bindings now fail comparisons as well as decode/encode, and PNG `tRNS` transparent pixels decode as `0, 0, 0, 0` like `pngjs`.
