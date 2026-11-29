---
'@e2e-dev/web': patch
'e2e': patch
---

A name or label in the web tree drops zero-width spaces and soft hyphens, as Playwright's `getByRole` does. `<a href="https://example.com/privacy">Datenschutz&shy;erklärung</a>` reads as `link "Datenschutzerklärung"`, so `toHaveAccessibleName('Datenschutzerklärung')` holds for the link `getByRole('link', { name: 'Datenschutzerklärung' })` finds; it used to fail on the hidden character. An exact `getByLabel` and `toHaveAccessibleName` drop them from the text a test passes too, so a name copied from a page with its hidden soft hyphen still matches.
