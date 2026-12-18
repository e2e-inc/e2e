---
'e2e': patch
'@e2e-dev/core': patch
---

Add `APIRequestError.kind` to distinguish network failures, refused redirects, timeouts and aborts in `request` calls. Failed calls keep the `ACTION_FAILED` code.

On abort, `error.cause` preserves `signal.reason`. e2e omits the reason from its own error messages, while assertions that print the error can expose that reason in reports.

Refused redirects now report `refused a redirect` with the HTTP status unless `integrity` is set. With `integrity`, Fetch rejects the redirect before it exposes the status.

```ts
import type { APIRequestError } from 'e2e';

try {
  await request.get('/api/export', { signal: controller.signal });
} catch (error) {
  if ((error as APIRequestError).kind !== 'aborted') throw error;
}
```

See [request failures](https://e2e.com/docs/reference/request#telling-failures-apart).
