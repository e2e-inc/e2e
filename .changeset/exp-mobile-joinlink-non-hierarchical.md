---
'@e2e-dev/mobile-experimental': patch
---

Fix `app.linkBase` joining non-hierarchical bare schemes (such as `tel:` or `mailto:`) without inserting a leading slash.
