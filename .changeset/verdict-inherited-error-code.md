---
'@e2e-dev/core': patch
---

A custom executor's verdict whose `errorCode` is an `Object.prototype` name, such as `toString` or `constructor`, fails with `MODEL_OUTPUT_INVALID` as any unknown code does. It used to pass the check and reach the report as an error code with no category or exit code.
