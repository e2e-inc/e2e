---
'e2e': patch
---

Fix `expect(locator).toHaveScreenshot()` comparing only the part inside the viewport of a match larger than the viewport. Engines that capture `fullPage`, such as web and Electron, now compare the whole match, as Playwright does.
