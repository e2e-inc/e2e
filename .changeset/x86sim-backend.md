---
'@e2e-dev/mobile-experimental': patch
---

Add an experimental `x86sim:` iOS simulator backend on Linux x86-64 for internal and self-hosted workflows.

```ts
mobile({
  platform: 'ios',
  device: 'x86sim:iphone-17',
  app: { bundleId: 'com.example.app' },
});
```

See [iOS simulators on Linux (x86sim)](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#ios-simulators-on-linux-x86sim). Apple's EULA limits simulator runtimes to Apple hardware.
