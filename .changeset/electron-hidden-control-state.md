---
'@e2e-dev/electron': patch
---

A control the page hides and draws another way (a checkbox under a styled label, a switch built with `ElementInternals`, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` in its own tree, a disabled `<optgroup>`, or an `aria-disabled` ancestor, its slot's included; checked by its own state when it is indeterminate; an option selected by its own state; and its value, for a roleless editor and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.
