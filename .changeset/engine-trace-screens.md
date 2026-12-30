---
'@e2e-dev/core': patch
---

Add `traceScreens` to `EngineLaunchOptions`, so an engine can tell whether a traced handle should read the screen again after each action.

```ts
async launch({ traced, traceScreens = traced, onEvent, signal }) {
  // read and emit a `snapshot` after an action only when traceScreens is true
}
```

See [`launch`](https://e2e.com/docs/reference/engine#launch).
