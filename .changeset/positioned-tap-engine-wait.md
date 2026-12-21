---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Fix `locator.tap({ position })` and `locator.click({ position })` landing in the wrong spot while an element moves. The runner now sends `position` on `tap` directly to `perform` instead of tapping a fixed point right away.

Custom engines that declare `tap` must honor `position` in `perform` (waiting for the node to stop moving before tapping its top-left corner plus the offset) or throw `UNSUPPORTED_CAPABILITY`. Without that, an existing engine ignores `position` and taps its default point without an error.

#### Migration

Handle `action.position` in `perform`, or reject it with `UNSUPPORTED_CAPABILITY`:

```diff
  if (action.kind === 'tap') {
+   if (action.position) {
+     throw new EngineError('UNSUPPORTED_CAPABILITY', 'Positioned taps are not supported', {
+       retryable: false,
+     });
+   }
    await tapNode(node);
  }
```
