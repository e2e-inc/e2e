---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Add `screencast.maskFields` to hide moving inputs, textareas and selects while recording a single page in local Chromium.

```ts
web({ app: { url: 'http://localhost:3000' }, screencast: { maskFields: true } });
```

[Recording limits and setup](https://e2e.com/docs/reference/web#screencast)
