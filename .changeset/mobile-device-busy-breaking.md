---
'@e2e-dev/mobile': minor
'@e2e-dev/mobile-experimental': minor
---

**Breaking:** Report busy mobile devices with `DEVICE_BUSY` instead of `ENGINE_FAILURE` (explicit per-launch `device` overrides and intra-run worker reservations keep `UNSUPPORTED_CAPABILITY`).

#### Migration

Update error checks that matched `ENGINE_FAILURE` for busy devices to match `DEVICE_BUSY`:

```diff
- if (error.code === 'ENGINE_FAILURE' && /already in use|owned by|held by|drives the device/i.test(error.message)) {
+ if (error.code === 'DEVICE_BUSY') {
    retryLater();
  }
```
