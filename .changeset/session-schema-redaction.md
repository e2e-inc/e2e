---
"e2e": patch
---

Keep non-plain tool input schema nodes untouched without running getters, proxy traps, or `toJSON`, and fail schemas nested too deep or cyclic with `POLICY_DENIED` naming the tool.
