---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix names gluing words together when an `alt`, `aria-label`, `title`, or SVG `<title>` inside a name from content starts or ends with a space. `<a>Docs<img alt=" (new tab)"></a>` is now named `Docs (new tab)` in `screen.tree()`, `getByRole`, and raw `role=` selectors.
