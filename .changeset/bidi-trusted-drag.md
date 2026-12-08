---
'@e2e-dev/bidi': patch
---

On Chromium, an HTML drag (`dragTo`, or a swipe from a `draggable` element) is now a trusted drag: the browser fires every drag event with its own `DataTransfer`, as on `@e2e-dev/web`, so an app that checks `event.isTrusted` takes the drop. Firefox still fires the drag events in the page.
