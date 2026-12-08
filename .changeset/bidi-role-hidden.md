---
'@e2e-dev/bidi': patch
---

`screen.getByRole` finds what it finds on `@e2e-dev/web`. It left out an element with no size, so an empty `<div role="button" aria-label="…">` and every option of a closed `<select>` were not found, and a `visibility: hidden` option was left out though Playwright keeps it. A mixed checkbox (`indeterminate`, `aria-checked="mixed"`) or toggle button (`aria-pressed="mixed"`) now matches neither `checked: true` nor `checked: false`, nor either `pressed` value.
