---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
'@e2e-dev/mobile': patch
'@e2e-dev/web': patch
---

Fix locator matching (`getByRole`, `getByText`, `getByLabel`, `getByDisplayValue`, `getByTestId`, `filter`, and `getByPlaceholder` on engines that support it), text assertions (`toHaveText`, `toContainText`, `toHaveAccessibleName`, `toHaveTitle`), and `context.waitForScreen({ title })` / `context.screens({ title })` failing to match decomposed Unicode (NFD) strings and non-breaking spaces (`\u00A0`) from macOS Accessibility APIs against NFC queries and regular expressions. Exact string `getByLabel` on `@e2e-dev/web` matches NFC as well, while `toHaveAttribute`, `toHaveClass`, DOM `data-testid` queries, and `toHaveValue` keep distinct Unicode spellings separate.

`RegExp` matchers for locators, text assertions, and window titles now run against NFC-normalized, whitespace-collapsed text rather than raw text. Patterns targeting decomposed NFD code points or literal non-breaking or repeated spaces (for example `/^cafe\u0301$/` or `/Apple\u00A0x/`) now match against the normalized form instead.
