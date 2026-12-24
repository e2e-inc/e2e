---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `.replay.yaml` file names splitting words at letters such as `ł`, `ø` and `ß`. A test titled "płatność kartą" now records to `platnosc-karta` instead of `p-atnosc-karta`. Existing recordings keep their names.
