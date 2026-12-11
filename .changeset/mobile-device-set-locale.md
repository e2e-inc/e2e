---
'@e2e-dev/mobile': patch
---

Add `device.setLocale(locale)` to switch device language and region via a BCP 47 tag (such as `'fr-FR'` or `'zh-Hans-CN'`) on iOS simulators and Android 8.0+.

```ts
await context.setLocale('fr-FR');
```

Automatically restores the device's original locale when the test ends.
