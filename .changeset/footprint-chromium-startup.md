---
'@e2e-dev/web': patch
---

Stop spawning an unused `about:blank` startup renderer process in headless Chromium launches and disable extra background Chromium features (`--disable-sync`, `--disable-stack-profiler`, `--disable-gpu-shader-disk-cache`).
