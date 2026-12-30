---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Bind `unique()` inputs to field fills in custom executors, so a matching label or row ID can't be taken for the value.

#### Migration

Pass the JSON Pointer from `step.inputParams` to `actions.typeParam`, and implement this method in action adapters.

```diff
- await actions.type(target, name)
+ await actions.typeParam(target, '/name')
```
