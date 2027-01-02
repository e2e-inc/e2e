---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByRole('heading')` missing Chrome/WebView headings on Android when `AccessibilityNodeInfo` reports `roleDescription: "heading"` without setting `isHeading()`.
