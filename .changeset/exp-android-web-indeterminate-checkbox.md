---
'@e2e-dev/mobile-experimental': patch
---

Map Android Chrome indeterminate checkbox state descriptions (`"Partially Checked"` / `"Indeterminate"`) to `checked: 'mixed'` so `getByRole('checkbox', { checked: false })` no longer falsely matches indeterminate checkboxes.
