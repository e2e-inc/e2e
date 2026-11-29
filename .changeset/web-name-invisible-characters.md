---
'@e2e-dev/web': patch
---

A name in the web tree drops zero-width spaces and soft hyphens, as Playwright's `getByRole` does. `<a href="https://example.com/privacy">Datenschutz&shy;erklärung</a>` reads as `link "Datenschutzerklärung"`, so `toHaveAccessibleName('Datenschutzerklärung')` holds for the link `getByRole('link', { name: 'Datenschutzerklärung' })` finds; it used to fail on the hidden character.
