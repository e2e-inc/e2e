---
'@e2e-dev/electron': patch
'@e2e-dev/bidi': patch
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

`@e2e-dev/electron` reads a window with the in-page reader `web()` and `bidi()` use, so an Electron window has the roles, names, and values a web page has, except inside iframes, which Electron still does not enter. Observations and locators can change for an existing test:

- Roles and names follow the web engines' rules where Chromium's accessibility tree named a node differently.
- A locator finds content behind a modal dialog; acting on it is still refused.
- A text query answers with the element that holds the text, not the control around it, and no longer matches text that sits beside other elements with no element of its own.
- A role set through `ElementInternals` is not read.
- A `display: none` checkbox or radio is hidden, also when its label draws it; one with no size that a visible label draws still reads as shown.
- A locator fails, rather than answer from a partial read, in a window with more than 50,000 elements.
- An observation lists up to 3,000 nodes, down from 5,000.

On `bidi()` and `electron()`, a role query reads a level as `web()` does: a heading tag's level wins over its `aria-level`, and `level` matches the `aria-level` of a list item, row, or tree item. On `bidi()`, a role query also finds a checkbox or radio that has no box and is drawn by its label, which the observation already listed.
