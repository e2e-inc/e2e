---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `tap()` and other element actions acting at once on a disabled form-associated custom element, such as a design-system button inside `<fieldset disabled>`, while `isEnabled()` reads it as disabled. The action now waits until the element is enabled, as it does for a native `<button>`.
