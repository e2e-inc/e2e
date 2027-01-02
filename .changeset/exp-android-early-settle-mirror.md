---
'@e2e-dev/mobile-experimental': patch
---

Allow Android 14+ sessions (whose virtual display mirror tracks past quiet frames) to query `settle()` during the final portion of a transition window even when `limitMs <= quietMs`, saving ~100 ms per back-to-back screen action when transitions finish early.
