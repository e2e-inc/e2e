# @e2e-dev/argent

Run `@e2e-dev/mobile` tests on [Argent Cloud](https://argent.swmansion.com) iOS simulators.
Each worker gets its own cloud machine and simulator, its build installed, and automatic cleanup.

```ts
import { mobile } from '@e2e-dev/mobile';
import { argent } from '@e2e-dev/argent';

const engine = mobile({ platform: 'ios', device: argent() });
```

Set `ARGENT_CLOUD_API_KEY` in the run environment and put
[`sim-remote`](https://github.com/software-mansion/sim-remote-releases/releases/latest)
1.0.1 or newer on `PATH` (or set `SIM_REMOTE_BIN`). Keep the file named `sim-remote`:
rename a downloaded `sim-remote-<target>`, because sim-remote starts its daemon by that
name. The provider runs on Apple silicon Macs and on Linux (x86_64 or arm64) and needs no Xcode.

See the [integration guide](https://e2e.com/docs/integrations/argent) for setup and options.

## How it works

Each worker logs in its own `sim-remote` session, which acquires a machine, and starts a
local agent-device daemon whose `xcrun`, `xcodebuild` and `plutil` are shims that run
simulator commands on that machine, the way Argent Cloud runs Maestro and Appium. The
daemon runs agent-device's prebuilt iOS runner from its GitHub release, checked against
the release's sha256. Off macOS, a preload (`shims/agent-device-host.cjs`) tells
agent-device it runs on a Mac.
