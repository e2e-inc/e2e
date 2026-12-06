---
'@e2e-dev/core': patch
'e2e': patch
---

Redact recorded text after stripping terminal controls, not before. A value the app shows with an ANSI escape through its middle used to have the escape removed after redaction had already run, which joined the halves back into the whole value: it reached `report.json`, the markdown, JUnit, and the trace as text. The order now lives in one helper, `recordedText`, used by an error's message, stack, and details, and by a runtime skip reason, a static skip reason, and an expected-failure reason.
