---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix a secret filled into a password field landing in a plain text field when the app moves focus during the fill. A `fill()` with a secret, or an agent's secret fill, now sets a password field's value in one step and fires `input` and `change`, and fails with `ACTION_FAILED` if the field lost focus first.
