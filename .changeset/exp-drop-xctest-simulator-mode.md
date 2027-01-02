---
'@e2e-dev/mobile-experimental': minor
---

**Breaking:** Remove `DeviceSessionConfig.backend` and support for running XCTest on iOS simulators.

#### Migration

Omit `backend` when calling `openSession` directly. The driver selects the backend from `platform` and `deviceId`. iOS simulators use `ios-sim`, and physical iPhones and iPads use `ios-xctest`.

```diff
- openSession({ platform: 'ios', deviceId, backend: 'ios-xctest' }, call)
+ openSession({ platform: 'ios', deviceId }, call)
```
