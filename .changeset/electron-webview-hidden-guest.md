---
'@e2e-dev/electron': patch
---

Fix `tap()`, `check()`, and `toBeVisible()` passing on a `<webview>` guest screen while the host window hides or covers the `<webview>`.

`tap()`, `check()`, `hover()`, and `longPress()` on the guest now wait until the `<webview>` is visible and not covered at that element, and the guest's elements count as hidden while the host hides the `<webview>`.
