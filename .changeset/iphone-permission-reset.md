---
'@e2e-dev/mobile-experimental': patch
---

Add `context.setPermission(permission, 'reset')` on a physical iPhone or iPad, so the app asks for the permission again.

```ts
await context.setPermission('microphone', 'reset');
await app.open();
```

It works for `camera`, `microphone`, `photos`, `contacts`, `calendar`, `reminders`, `location`, and `media-library`. Calls a physical device does not support, such as `grant`, `shake()`, or `setLocale()`, now fail with the reason.
