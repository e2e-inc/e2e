---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByRole()` missing web page elements on the iOS simulator, in Safari and in web views.

It now finds `<select>` as `combobox`, `aria-haspopup` triggers and `aria-pressed` toggles as `button` (with the `pressed` filter), open dialogs as `dialog` or `alertdialog`, `role="alert"` as `alert`, and menu items as `menuitem`. `getByRole('heading', { level })` matches the heading's level, which is no longer its value. Names of dialogs and alerts no longer end with VoiceOver words such as `web dialog`.
