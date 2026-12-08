---
'@e2e-dev/bidi': patch
---

`screen.getByLabel` on a `bidi()` target reads a regular expression or a substring in Playwright's label precedence, as `@e2e-dev/web` does: a control's `aria-labelledby` targets, else its `aria-label`, else its `<label>` elements. A field with `aria-labelledby` naming "New Label", `aria-label="Old Label"`, and a `<label>` "Native Label" is no longer found by `/Old/` or `/Native/`. An exact string still matches any of its labels.
