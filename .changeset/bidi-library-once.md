---
"@e2e-dev/bidi": patch
---

Cache the `@e2e-dev/bidi` in-page reader library per document instead of resending 150 KB on every locate, action, and assertion poll.

The library is stored via an unreachable protocol handle and re-sent after navigation, cutting browser CPU and round-trip latency.
