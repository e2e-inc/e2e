---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Fix `filter({ has })` and `or()` mixing a held screen and the active screen when combining `screen.locator()` with another locator.

Queries now stay pinned to the screen the locator came from, and combining locators from two different screens throws `INVALID_LOCATOR`. See [context](https://e2e.com/docs/reference/context).
