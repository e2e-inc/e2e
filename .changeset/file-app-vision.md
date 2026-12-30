---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

Use the semantic tree for agent steps on `file:` apps, even with
`vision: true`. `vision: 'only'` fails with `POLICY_DENIED`. Skip automatic
assertion and failure screenshots and withhold the tree of files opened
outside the app directory. Explicit screenshots and video can still capture
the screen.
