---
'@e2e-dev/web': patch
---

A name or label in the web tree drops zero-width spaces and soft hyphens, as Playwright's `getByRole` does. `<a href="https://example.com/privacy">Datenschutz&shy;erklärung</a>` reads as `link "Datenschutzerklärung"`, so `toHaveAccessibleName('Datenschutzerklärung')` holds for the link `getByRole('link', { name: 'Datenschutzerklärung' })` finds; it used to fail on the hidden character. `getByRole` and an exact `getByLabel` drop them from the name a test passes too, so a name copied from the page, hidden soft hyphen and all, still finds the control. `toHaveAccessibleName` compares the text it is passed as written, so that text should omit them.
