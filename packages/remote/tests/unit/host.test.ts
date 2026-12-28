import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineEngine, type Engine } from '@e2e-dev/core/engine';
import { afterEach, expect, it } from 'vitest';
import { serveEngine, type EngineHost } from '../../src/index.ts';

const token = 'loopback-test-credential';
const hello = { protocol: 10, name: 'scripted', version: '1.2.3', platform: 'test' };
const scripted = { name: 'scripted', version: '1.2.3', platform: 'test', appIdentity: () => 'scripted' };
const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

async function serve(extra: Partial<Engine> = {}, leaseMs?: number) {
  const engine = defineEngine({ ...scripted, ...extra });
  const host = await serveEngine({ engine: () => engine, token, ...(leaseMs && { leaseMs }) });
  hosts.push(host);
  return host;
}

it('refuses a token or a lease too short to work', async () => {
  const engine = () => defineEngine(scripted);
  await expect(serveEngine({ engine, token: 'fifteen-chars-0' })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await expect(serveEngine({ engine, token, leaseMs: 500 })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
});

it('gives disposers a budget that a call ignoring its abort cannot use up', async () => {
  const aborted: Record<string, boolean> = {};
  const host = await serve(
    {
      async start() {
        return {
          async launch() {
            return {
              keyboard: { type: () => new Promise<void>(() => {}), press: async () => {} },
              async dispose({ signal }) {
                aborted.session = signal.aborted;
              },
            };
          },
          async dispose({ signal }) {
            aborted.runtime = signal.aborted;
          },
        };
      },
    },
    1500,
  );
  const run = 'stuck-call-runner-lease';
  const send = (method: string, path: string, body: unknown) =>
    fetch(host.endpoint + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'x-run': run },
      body: JSON.stringify(body),
    });
  const result = async (response: Response) => {
    const lines = (await response.text()).trimEnd().split('\n');
    return (JSON.parse(lines.at(-1)!) as { result?: unknown }).result;
  };
  await send('POST', '/run', { ...hello, id: run });
  const runtime = await result(await send('POST', '/start', { id: 'r', options: { headed: false } }));
  await send('POST', '/session', { id: 's', runtime, options: {} });
  await send('POST', '/session/s/e2e/keyboard.type', { id: 't', session: 's', args: [{ text: 'x' }], options: { timeoutMs: 60_000 } });
  const released = await send('DELETE', '/run', { id: 'd', options: { timeoutMs: 300 } });
  expect(await released.text()).toContain('waiting for remote calls');
  expect(aborted).toEqual({ session: false, runtime: false });
});

it.skipIf(process.platform === 'win32')('sweeps the files of a host that died, whatever its pid, and no live one', async () => {
  const dir = join(tmpdir(), `e2e-remote-${process.getuid!()}-crashed`);
  const owner = spawn(
    process.execPath,
    [
      '-e',
      `
    const fs = require('node:fs');
    fs.mkdirSync(process.argv[1]);
    fs.writeFileSync(process.argv[1] + '/build', 'left behind');
    require('node:net').createServer().listen(process.argv[1] + '/lock', () => console.log('claimed'));
  `,
      dir,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    await once(owner.stdout, 'data');
    await serve();
    expect(existsSync(join(dir, 'build'))).toBe(true);
  } finally {
    owner.kill('SIGKILL');
    await once(owner, 'exit');
  }
  await serve();
  expect(existsSync(dir)).toBe(false);
});

it.skipIf(process.platform === 'win32')('sweeps the files of a dead host that had no room for a socket, and no live one', async () => {
  const owned = (name: string, pid: number) => {
    const dir = join(tmpdir(), `e2e-remote-${process.getuid!()}-${name}`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'lock'), `${pid} ${hostname()}`);
    return dir;
  };
  const dead = owned('file-lock-dead', spawnSync(process.execPath, ['-e', '']).pid);
  const live = owned('file-lock-live', process.pid);
  try {
    await serve();
    expect([existsSync(dead), existsSync(live)]).toEqual([false, true]);
  } finally {
    for (const dir of [dead, live]) rmSync(dir, { recursive: true, force: true });
  }
});
