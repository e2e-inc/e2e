---
'@e2e-dev/core': patch
---

Fix `--ai-trace` writing Node `Buffer` values as raw byte arrays instead of `[binary N bytes omitted]`.

`Buffer` payloads in tool results, provider metadata, and AI SDK message copies are now omitted like `Uint8Array` and `ArrayBuffer`, preventing unredacted bytes from reaching trace files (the model still receives the bytes; see #2597).
