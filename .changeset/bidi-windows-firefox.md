---
'@e2e-dev/bidi': patch
---

`bidi({ browser: 'firefox' })` downloads its pinned Firefox on Windows x64 and Windows arm64, from Mozilla's installer, which it unpacks without installing. Chromium on Windows arm64, which Chrome for Testing has no build for, fails with a message that names `executablePath` and Firefox.
