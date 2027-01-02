---
'@e2e-dev/web': patch
---

Speed up `screen.locator()` with a selector-only `within` scope on large pages. In the main frame, only matches inside the scope count toward the 50,000-candidate limit.
