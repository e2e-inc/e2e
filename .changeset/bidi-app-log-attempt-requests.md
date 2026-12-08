---
'@e2e-dev/bidi': patch
---

The app log's network lines (failed requests and error responses) come only from the attempt's own tabs and frames. A failed request of another tab in the same browser, such as one open in a browser `connect` attaches to, was logged as the test's.
