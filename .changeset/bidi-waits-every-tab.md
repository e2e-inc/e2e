---
'@e2e-dev/bidi': patch
---

`browser.waitForRequest()`, `waitForResponse()`, `waitForDownload()`, and `waitForDownloads()` now hear every tab of the attempt, not only the tab that was active when the wait began, as on `@e2e-dev/web`. A request a background screen sends, or a download it starts, no longer times the wait out.
