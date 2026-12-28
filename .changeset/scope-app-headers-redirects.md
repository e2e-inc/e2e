---
'@e2e-dev/web': minor
---

**Breaking:** Send `app.headers` on a redirect only when it lands on the app's origin or one in `app.credentialOrigins`, matching `app.basicAuth`.

They are no longer forwarded when a redirect leaves those origins, such as to an identity provider. A redirect from another origin back to an allowed one now carries them. An `Authorization` header set by `route.continue()` is also dropped when a redirect crosses origins.

#### Migration

List each redirect target that needs the headers:

```diff
  web({
    app: {
      url: 'https://preview.example.com',
      headers: { 'x-preview-token': process.env.PREVIEW_TOKEN ?? '' },
+     credentialOrigins: ['https://login.preview.example.com'],
    },
  });
```

See [`credentialOrigins`](https://e2e.com/docs/reference/web#credentialorigins).
