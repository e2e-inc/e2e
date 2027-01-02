---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Fix `locator.tap({ position })` and `locator.click({ position })` landing in the wrong spot while an element moves. The runner now sends `position` on `tap` to `perform` instead of calling `performAt`, gated by `actions.position: true`.

Custom engines that want to support positioned taps must declare `actions: { kinds: [...], position: true }` and honor `action.position` in `perform` (waiting for the node to stop moving before tapping its top-left corner plus the offset). Engines that do not declare `actions.position: true` now fail `tap({ position })` up front with `UNSUPPORTED_CAPABILITY` instead of falling back to `performAt`.

#### Migration

Declare `position: true` on `actions` and handle `action.position` in `perform`:

```diff
- actions: { kinds: ['tap'] },
+ actions: { kinds: ['tap'], position: true },
  async perform(ref, action) {
    if (action.kind === 'tap') {
+     if (action.position) {
+       await tapNodeAtOffset(ref, action.position);
+       return;
+     }
      await tapNode(ref);
    }
  }
```
