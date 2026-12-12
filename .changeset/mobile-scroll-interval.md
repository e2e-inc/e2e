---
'@e2e-dev/mobile': patch
'@e2e-dev/core': patch
'e2e': patch
---

Add `scrollInterval` to `mobile()` so `screen.scrollUntilVisible()` can swipe again sooner without shortening the wait before a tap.

```ts
mobile({ platform: 'ios', transition: 1_500, scrollInterval: 500 });
```

See [scrollInterval](https://e2e.com/docs/reference/mobile#scrollinterval).
