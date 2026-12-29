import net from 'node:net';
import path from 'node:path';
import { onDiskPath } from '@e2e-dev/core/lib/internal/paths';
import { claimSocket, lockAddress } from '../internal/local-socket.ts';

export async function lockOutput(output: string, projectRoot: string): Promise<() => void> {
  const server = net.createServer((client) => client.destroy());
  server.unref();
  const shown = path.relative(projectRoot, output);
  await claimSocket(server, lockAddress('e2e-output', onDiskPath(output)), {
    busy: `another run is using the output directory ${shown}; wait for it to end or stop it, or pass --output <dir> to give this run its own`,
    staleLock: (lock) => `${lock} was left by a run killed while it started; remove it and run again`,
  });
  return () => void server.close();
}
