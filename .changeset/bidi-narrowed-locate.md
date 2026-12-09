---
"@e2e-dev/bidi": patch
---

A locator built from CSS or XPath selectors, chains of them, `nth()`, `or()`, `filter()`, and `getByTestId()` reads only the elements it can match, not every element of the page. On a page of 60,000 elements, `toHaveCount(0)` for a missing element answers at once instead of after a read of the whole page. A locator with a role, text, label, placeholder, or value query, or a frame, still reads the whole page, and so does a locator whose chain reaches an element the narrowed read did not list. Each match is now one node without the nodes under it, as on `web()`, and a locate that took the narrowed read hands the trace no screen; the screen an action leaves is still traced.
