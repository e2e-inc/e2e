# @e2e-dev/remote

Remote engines for [`e2e`](https://www.npmjs.com/package/e2e): run tests on
one machine and drive the app on another. `serveEngine()` hosts any e2e
engine on the machine that can drive the app, and `remote()` is the engine a
test runner elsewhere puts in its config. Tests, assertions, the agent, and
reports stay on the runner.

> **Experimental.** The `@e2e-dev/remote` API, protocol, and behavior can
> change in any release, including a patch. Pin `@e2e-dev/remote` to an exact
> version on both machines.

## Install

Install it on both machines, next to the engine you host:

```bash
npm install --save-dev @e2e-dev/remote
```

## Usage

On the machine that can drive the app:

```ts title="host.ts"
import { serveEngine } from '@e2e-dev/remote';
import { web } from '@e2e-dev/web';

const host = await serveEngine({ engine: web, port: 4310, token: process.env.E2E_REMOTE_TOKEN! });
console.log(`serving ${host.endpoint}`);
```

On the runner:

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { remote } from '@e2e-dev/remote';
import { web } from '@e2e-dev/web';

export default {
  targets: [
    {
      name: 'web',
      engine: remote({
        endpoint: 'http://127.0.0.1:4310',
        token: process.env.E2E_REMOTE_TOKEN!,
        engine: web,
        options: { app: { url: 'http://localhost:3000' } },
      }),
    },
  ],
} satisfies E2EConfig;
```

Pass `remote()` the same engine, at the same version, that the host
serves. The target keeps that engine's types, name, and version, so tests
don't change and cached steps and saved sessions are shared with local
runs. The host opens `app.url`, so the app must be reachable from there.

Both sides take the engine uncalled. Pass `remote()` the `options` you would
give the engine locally, its `app` included, and the host creates its engine
from them for your run.

The host listens on `127.0.0.1` by default, requires the token on every
request, and speaks plain HTTP: set `host` to reach it from another machine,
and put a TLS proxy in front on a network you don't trust. It serves one run
at a time. `GET /health` needs no token and answers `200` with
`busy`, the host's `protocol` number, its `remoteVersion` and `coreVersion`,
and the `engine` name and version, for an orchestrator to probe.
`app.appPath` in `options` names an app on the host. To send a build
from the runner instead, set `uploadApp: true` in `remote()`. The host
installs and runs what it is sent.
The host keeps the builds and files it has received for as long as it runs,
so the runner skips sending one the host already has.

A runner that goes away without ending its run keeps the host until it has
been silent for `leaseMs`, 30 seconds by default. A reverse proxy in front
needs no body limit setting: the runner puts at most 512 KiB in one request
and sends anything larger in parts.

## Run the host in Docker

```dockerfile title="Dockerfile"
FROM node:24-bookworm-slim
WORKDIR /host
COPY package.json package-lock.json ./
RUN npm ci && npx e2e-web install chromium --with-deps
COPY host.mjs ./
EXPOSE 4310
CMD ["node", "host.mjs"]
```

```js title="host.mjs"
import { serveEngine } from '@e2e-dev/remote';
import { web } from '@e2e-dev/web';

const host = await serveEngine({ engine: web, host: '0.0.0.0', port: 4310, token: process.env.E2E_REMOTE_TOKEN });
process.once('SIGTERM', () => void host.close().finally(() => process.exit(0)));
```

```bash
docker run --init --rm --env E2E_REMOTE_TOKEN --publish 127.0.0.1:4310:4310 e2e-host
```

`--init` reaps the browsers the host starts. In GitHub Actions, start the
container in the job with `--network host` and wait for `/health` before
`e2e run`; the docs have the workflow.

Options, limits, and the security notes live at
[e2e.com/docs/remote-engines](https://e2e.com/docs/remote-engines).

## License

Apache-2.0
