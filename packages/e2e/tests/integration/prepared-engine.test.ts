import { launch, prepare } from '@e2e-dev/core';
import { defineEngine } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { gate } from '../helpers/gate.ts';

describe('prepared engine ownership', () => {
  it('closes before provisioning when cancelled during output directory creation', async () => {
    let acquired = false;
    const runtime = prepare(defineEngine({
      name: 'local', platform: 'local', version: '1',
      prepare: async () => { acquired = true; return {}; },
    }));
    const opening = expect(launch(runtime)).rejects.toMatchObject({ code: 'CANCELLED' });
    await runtime.close();
    await opening;
    expect(acquired).toBe(false);
  });

  it('pins nested app settings and accepts an unchanged undefined agent', async () => {
    await using runtime = prepare(defineEngine({ name: 'local', platform: 'local', version: '1' }));
    const args = ['original'];
    const options = { app: { launchArguments: args }, agents: { optional: undefined } };
    await launch(runtime, options);
    await launch(runtime, { ...options, headed: undefined });
    args[0] = 'changed';
    await expect(launch(runtime, options)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it.each(['start', 'open'])('cancels an uncooperative %s and disposes the late result once', async (stage) => {
    const blocked = gate();
    const resume = gate();
    const disposed = gate();
    const closed: string[] = [];
    const block = async () => {
      blocked.open();
      await resume.promise;
    };
    const runtime = prepare(defineEngine({
      name: 'local', platform: 'local', version: '1',
      prepare: async () => ({ dispose: async () => { closed.push('reservation'); } }),
      start: async () => {
        if (stage === 'start') await block();
        return {
          open: async () => {
            await block();
            return { dispose: async () => { closed.push('handle'); disposed.open(); } };
          },
          dispose: async () => {
            closed.push('runtime');
            if (stage === 'start') disposed.open();
          },
        };
      },
    }));
    const signal = new AbortController();
    const opening = expect(launch(runtime, { signal: signal.signal, timeout: 2_000 })).rejects.toMatchObject({ code: 'CANCELLED' });
    await blocked.promise;
    if (stage === 'open') signal.abort();
    const closing = runtime.close();
    await opening;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toEqual([]);
    resume.open();
    await disposed.promise;
    await closing;
    expect(closed).toEqual(stage === 'start' ? ['runtime', 'reservation'] : ['handle', 'runtime', 'reservation']);
  });
});
