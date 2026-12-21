---
e2e: patch
'@e2e-dev/core': patch
---

Add `e2e run --no-model` to replay recorded actions in CI and fail the test when a step needs a live model, even if the test catches the error.

```sh
e2e run --no-model
```

[Run without a model](https://e2e.com/docs/cache#run-without-a-model)
