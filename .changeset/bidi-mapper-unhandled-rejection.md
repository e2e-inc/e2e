---
'@e2e-dev/bidi': patch
---

Fix `bidi({ browser: 'chromium' })` closing the browser and dropping the log line on valid `console` calls with more or fewer arguments than `%` specifiers.

Console output now follows the Chrome DevTools `%` formatting documented under `appLog` in [`report.json`](https://e2e.com/docs/reference/reporters#report-json), so styled `%c` and `%%` calls log different text.
