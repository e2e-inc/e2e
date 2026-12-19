import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { AppProcess } from '../../src/app-process.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { resolveOptions } from '../../src/options.ts';
import { Windows } from '../../src/windows.ts';

vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: vi.fn() }));

it('reports the last stderr line when the app exits before the pipe closes', async () => {
  vi.useFakeTimers();
  try {
    const stderr = new PassThrough();
    const child = Object.assign(new ChildProcess(), { stderr, stdio: [null, null, stderr, new PassThrough(), new PassThrough()] });
    vi.mocked(spawn).mockReturnValueOnce(child);
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const opening = app.launch(
      { executable: 'electron', projectRoot: '.', app: {}, env: {}, userDataDir: '.', events: { log: () => undefined, navigated: () => undefined, versions: () => undefined } },
      { signal: new AbortController().signal, timeoutMs: 3_000, origin: 'test' },
    );
    const failure = opening.catch((cause: unknown) => cause);
    stderr.write('license failure');
    child.emit('exit', 3, null);
    // The window check sees the exit before EOF completes the unterminated line.
    await vi.advanceTimersByTimeAsync(250);
    stderr.end();
    expect(await failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/exit code 3[\s\S]*license failure/) });
  } finally {
    vi.useRealTimers();
  }
});
