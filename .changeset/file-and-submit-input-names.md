---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toHaveAccessibleName()` reading an unlabelled file input as `""` or its `title`, and a labelled submit, reset, or button input as its `<label>`. A file input is now `Choose File` and a button input is its value, as Playwright and `getByRole()` read them. The agent's observation still shows these as before.
