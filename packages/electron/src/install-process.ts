/**
 * Runs the `electron` package's `install.js`, named in argv[2], while it
 * holds that package's install lock. The writer holds the lock, so a run
 * that is killed leaves no unlocked writer behind. `install.js` leaves at
 * once when the binary is in place: the check a process that waited needs.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { holdInstallLock, installLockPath } from './install-lock.ts';

const [script] = process.argv.slice(2) as [string];
const directory = path.dirname(script);

const release = await holdInstallLock(installLockPath(directory), () => {
  console.log('waiting for another run that is downloading the Electron binary');
});
// No signal handler: a cancelled run's signal ends this process at once, and its lock is taken over only once it is gone.
process.on('exit', release);
// `install.js` writes `path.txt` last. One left by an earlier download would call this one's binary ready while it is still being written.
const pathFile = path.join(directory, 'path.txt');
if (existsSync(pathFile) && !existsSync(path.join(directory, 'dist', readFileSync(pathFile, 'utf8').trim()))) rmSync(pathFile);
createRequire(script)(script);
