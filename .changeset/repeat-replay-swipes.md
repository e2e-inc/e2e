---
'@e2e-dev/core': patch
---

Speed up cached `agent.act()` steps that scroll through long lists on mobile when `transition` exceeds 500 ms. Once replay sees a new page of content, it caps the wait before the next screen swipe at 500 ms.
