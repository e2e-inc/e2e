---
'@e2e-dev/desktop': patch
---

Fix Windows controls inside a window disabled by a Win32, WinForms, or WPF modal dialog reading as enabled and accepting taps.

Non-hover/non-scroll actions now wait for the modal dialog to close within the timeout and fail with `ACTION_FAILED` if it stays open.
