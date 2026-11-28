/**
 * The process that downloads a project's Electron binary: it runs the
 * `electron` package's `install.js`, named in argv[2], while it holds that
 * package's install lock. The process that writes the binary is the one
 * that holds the lock, so a run that is killed leaves no unlocked writer
 * behind, and the next run waits for this process instead of extracting
 * over it. `install.js` leaves at once when the binary is in place, which
 * is the check a process that waited for the lock needs.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { holdInstallLock, installLockPath } from './install-lock.ts';

const [script] = process.argv.slice(2) as [string];

let release = (): void => undefined;
// `install.js` ends with `process.exit`, and a cancelled run ends this process with a signal: both release the lock.
process.on('exit', () => release());
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(1));

release = await holdInstallLock(installLockPath(path.dirname(script)), () => {
  console.log('waiting for another run that is downloading the Electron binary');
});
createRequire(script)(script);
