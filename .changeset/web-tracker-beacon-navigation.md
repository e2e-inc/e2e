---
'@e2e-dev/web': patch
---

Fix `context.trackRequests()` marking a `navigator.sendBeacon()` request as failed with `net::ERR_ABORTED` when the page navigates before the server answers. The beacon now settles with its response where the browser reports one, and stays pending where it does not.
