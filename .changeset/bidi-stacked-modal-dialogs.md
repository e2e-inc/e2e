---
'@e2e-dev/bidi': patch
---

Fix `@e2e-dev/bidi` observations exposing elements behind stacked modal dialogs when focus is outside both dialogs.

Only the topmost modal dialog is now listed, matching `@e2e-dev/web`.
