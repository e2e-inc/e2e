---
'@e2e-dev/web': patch
---

Fix `app.errors` on Chromium giving an empty `name` for an uncaught error built by a function constructor with `Error.captureStackTrace`, such as axios's `AxiosError`. The entry now has the error's own `name`, as Playwright reports it.
