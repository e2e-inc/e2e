---
"@e2e-dev/dom": patch
---

Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` now finds `<button><img role="presentation" alt="icon">Close</button>`.
