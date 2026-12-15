import { launch, prepare } from '@e2e-dev/core';
import { defineEngine } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { gate } from '../helpers/gate.ts';

describe('prepared engine ownership', () => {
  it('closes before provisioning when cancelled during output directory creation', async () => {
    let acquired = false;
    const runtime = prepare(defineEngine({
      name: 'local', platform: 'local', version: '1',
      provision: async () => { acquired = true; return {}; },
    }));
    const opening = expect(launch(runtime)).rejects.toMatchObject({ code: 'CANCELLED' });
    await runtime.close();
    await opening;
    expect(acquired).toBe(false);
  });

  it('rejects a timeout outside the timer range before provisioning', async () => {
    let prepared = false;
    const engine = defineEngine({
      name: 'local', platform: 'local', version: '1',
      provision: async () => { prepared = true; return {}; },
    });
    await expect(launch(engine, { timeout: 2 ** 31 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(prepared).toBe(false);
  });

  it('rejects client options on the owner', () => {
    const engine = defineEngine({ name: 'local', platform: 'local', version: '1' });
    expect(() => prepare(engine, { name: 'alice' } as never)).toThrow('name');
  });

  it('keeps the same app for every client without reading the settings again', async () => {
    const args = ['original'];
    const engine = defineEngine({
      name: 'local', platform: 'local', version: '1',
      prepare: async ({ app }) => ({
        launch: async () => {
          expect(app.declared['launchArguments']).toEqual(['original']);
          return { close: async () => undefined };
        },
        close: async () => undefined,
      }),
    });
    await using runtime = prepare(engine, { app: { launchArguments: args }, agents: { optional: undefined } });
    await launch(runtime);
    args[0] = 'changed';
    await launch(runtime);
  });

  it('refuses to reuse a runtime while a timed-out open could still acquire its slot', async () => {
    const resume = gate();
    const disposed = gate();
    let opens = 0;
    await using runtime = prepare(defineEngine({
      name: 'local', platform: 'local', version: '1',
      prepare: async () => ({
        launch: async () => {
          opens++;
          if (opens === 1) await resume.promise;
          return { close: async () => disposed.open() };
        },
        close: async () => undefined,
      }),
    }), { timeout: 100 });
    try {
      await expect(launch(runtime)).rejects.toMatchObject({ code: 'LAUNCH_TIMEOUT' });
      await expect(launch(runtime)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(opens).toBe(1);
    } finally {
      resume.open();
      await disposed.promise;
    }
  });

  it('reports disposal failure for a rejected handle and refuses further launches', async () => {
    const runtime = prepare(defineEngine({
      name: 'local', platform: 'local', version: '1',
      prepare: async () => ({
        launch: async () => ({
          measureViewportIntersection: async () => ({ intersects: true }),
          close: async () => { throw new Error('rejected handle leaked'); },
        }),
        close: async () => undefined,
      }),
    }));
    await expect(launch(runtime)).rejects.toThrow(/locate/u);
    await expect(launch(runtime)).rejects.toThrow(/close cleanly/u);
    await expect(runtime.close()).rejects.toThrow(/rejected handle leaked/u);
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
      provision: async () => ({ close: async () => { closed.push('reservation'); } }),
      prepare: async () => {
        if (stage === 'start') await block();
        return {
          launch: async () => {
            await block();
            return { close: async () => { closed.push('handle'); disposed.open(); } };
          },
          close: async () => {
            closed.push('runtime');
            if (stage === 'start') disposed.open();
          },
        };
      },
    }), { timeout: 2_000 });
    const signal = new AbortController();
    const opening = expect(launch(runtime, { signal: signal.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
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
