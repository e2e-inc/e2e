---
'e2e': patch
---

Fix `toEqual` and the matchers that follow its equality rules so `SharedArrayBuffer` values compare by their bytes, as `ArrayBuffer` values do. Before, any two `SharedArrayBuffer` values passed `toEqual` and `toMatchObject`.
