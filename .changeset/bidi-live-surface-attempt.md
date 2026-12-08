---
'@e2e-dev/bidi': patch
---

`surfaceOf(engine).send` and `.on` throw `INVALID_STATE` once the attempt ends, and a listener `on` added stops with the attempt. Before, a surface a test kept could still send commands to the browser and add listeners after its attempt ended.
