---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `isEnabled()`, `toBeEnabled()`, `toBeDisabled()`, and `getByRole(..., { disabled: true })` reading a `<fieldset disabled>` itself and every option of a `<select disabled>` as disabled. As in Playwright, only the controls inside the fieldset and the select itself are disabled.
