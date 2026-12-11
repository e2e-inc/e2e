---
'@e2e-dev/core': patch
---

Include all locator options (such as `level`, `checked`, and `exact`) in failure messages, step labels, and reports.

For example, `getByRole("heading", level: 2)` and `getByText("Pro", exact: false)` are now clearly distinguished.
