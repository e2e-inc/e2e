import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { defaultStateCommandRunner } from '../../src/state/runner.ts';

vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: vi.fn() }));

it.each(['cancellation', 'oversized output'])('waits for the state command to close after %s', async (failure) => {
  const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), kill: vi.fn(() => true) });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const controller = new AbortController();
  const pending = defaultStateCommandRunner.execBuffer('adb', ['shell'], { env: {}, signal: controller.signal, maxBytes: 1 });
  if (failure === 'oversized output') child.stdout.write('ab');
  controller.abort();
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('exit', null, 'SIGKILL');
  await expect(Promise.race([pending, Promise.resolve('pending')])).resolves.toBe('pending');
  child.emit('close', null, 'SIGKILL');
  await expect(pending).rejects.toMatchObject(failure === 'cancellation' ? { name: 'AbortError' } : { code: 'ENGINE_FAILURE' });
});
