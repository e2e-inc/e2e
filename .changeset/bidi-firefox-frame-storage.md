---
'@e2e-dev/bidi': patch
---

On Firefox, a saved session keeps a cross-site frame's `localStorage` and IndexedDB, and a restore puts them back where the frame reads them. Firefox now runs without partitioning cookies and storage by the page's site, as Chromium does in this engine and in `@e2e-dev/web`; before, the save left the frame's storage out.
