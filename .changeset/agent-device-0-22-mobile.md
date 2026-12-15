---
'@e2e-dev/mobile': minor
---

**Breaking:** Remove `'managed'` from `DeviceClientConfig.daemonLifecycle` (`'attach'` only) and refuse non-loopback plain-http `daemon.baseUrl` leases after upgrading `agent-device` to 0.22.4.

If your custom `DeviceProvider` returns a lease without `daemon`, install `agent-device` 0.22.4 to match the engine. Start the local daemon at `client.stateDir` or the default state directory before `acquire` returns. `agentDeviceLeases()` from `@e2e-dev/mobile/lease` already does this. The engine starts the default daemon automatically for local device pools.

#### Migration

```diff
+ import { ensureDaemon } from 'agent-device';
+
+ await ensureDaemon({ stateDir });
- return { id, client: { stateDir, daemonLifecycle: 'managed' } };
+ return { id, client: { stateDir } };
```

Remote `daemon.baseUrl` endpoints must use `https://` or loopback `http://` (use an SSH tunnel or Tailscale Serve, or set `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` to override). See [Hosted devices](https://e2e.com/docs/mobile#hosted-devices).

On an iOS simulator, `agent-device` now sends taps and field clears as native touchscreen and keyboard events with no XCTest fallback; a simulator that loses those services fails with `UNSUPPORTED_CAPABILITY` and a hint to restart it.
