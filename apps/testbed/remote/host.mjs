// Runs inside the host image (remote/Dockerfile) and serves one engine to
// runners outside the container, picked by E2E_REMOTE_ENGINE:
//   web (default)  the testbed app on the container's loopback, where the
//                  hosted browser opens it
//   electron       the Electron testbed app in ./electron-testbed, which is
//                  the host's project and not its working directory, so a
//                  run passes only if paths resolve against projectRoot
import { spawn } from 'node:child_process';
import path from 'node:path';
import { electron } from '@e2e-dev/electron';
import { serveEngine } from '@e2e-dev/remote';
import { web } from '@e2e-dev/web';

const APP_PORT = '4271';
const token = process.env.E2E_REMOTE_TOKEN;
if (!token) throw new Error('E2E_REMOTE_TOKEN is required');
const kind = process.env.E2E_REMOTE_ENGINE ?? 'web';

/** Start the testbed app and wait until it answers. */
async function startApp() {
  const app = spawn('node', ['app/server.mjs'], { env: { ...process.env, PORT: APP_PORT }, stdio: 'inherit' });
  app.once('exit', (code) => {
    console.error(`app exited with ${code}`);
    process.exit(1);
  });
  for (let attempt = 0; ; attempt += 1) {
    const up = await fetch(`http://127.0.0.1:${APP_PORT}/`).then(
      (response) => response.ok,
      () => false,
    );
    if (up) break;
    if (attempt === 100) throw new Error('app did not start');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return app;
}

let app;
let served;
if (kind === 'web') {
  app = await startApp();
  served = { engine: web };
} else if (kind === 'electron') {
  served = { engine: electron, projectRoot: path.resolve('electron-testbed'), allowUploads: process.env.E2E_REMOTE_ALLOW_UPLOADS === '1' };
} else {
  throw new Error(`Unknown E2E_REMOTE_ENGINE ${kind}`);
}

const host = await serveEngine({ ...served, host: '0.0.0.0', port: 4310, token });
console.log(`serving ${kind} at ${host.endpoint}`);

process.once('SIGTERM', () => {
  app?.removeAllListeners('exit');
  app?.kill();
  void host.close().finally(() => process.exit(0));
});
