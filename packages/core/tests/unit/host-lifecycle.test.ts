import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { exitCodeForCategory, type SerializedError } from '../../src/internal/errors.ts';
import { closeHost, openWithOutput, throwClosingErrors, type ClosingFailure, type HostOutput } from '../../src/run/host-lifecycle.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const PREFIX = 'e2e-host-lifecycle-';

function refused(dir: string): Error {
  return Object.assign(new Error(`EPERM: operation not permitted, rmdir '${dir}'`), { code: 'EPERM' });
}

function closeWith(output: HostOutput, hostFailures: SerializedError[] = []): Promise<ClosingFailure[]> {
  return closeHost({ session: async () => [], host: { close: async () => hostFailures }, output });
}

async function opened(given?: string): Promise<HostOutput> {
  return (await openWithOutput(given, PREFIX, async () => undefined)).output;
}

beforeEach(() => {
  vi.mocked(rm).mockClear();
});

describe('closeHost', () => {
  it('removes the temporary output directory it made', async () => {
    const output = await opened();
    await expect(closeWith(output)).resolves.toEqual([]);
    await expect(stat(output.dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a temporary output directory it could not remove, after what the host found', async () => {
    const output = await opened();
    vi.mocked(rm).mockRejectedValueOnce(refused(output.dir));
    const engine: SerializedError = { category: 'infrastructure', code: 'ENGINE_FAILURE', message: 'the browser did not exit', retryable: false };

    const errors = await closeWith(output, [engine]);

    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual(engine);
    expect(errors[1]?.message).toContain('EPERM');
    await rm(output.dir, { recursive: true, force: true });
  });

  it('reports the directory it could not remove as an infrastructure failure, not a test failure', async () => {
    const output = await opened();
    const cause = refused(output.dir);
    vi.mocked(rm).mockRejectedValueOnce(cause);

    const errors = await closeWith(output);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    expect(errors[0]?.message).toBe(`the temporary artifacts directory could not be removed: ${cause.message}`);
    expect(exitCodeForCategory(errors[0]!.category)).toBe(3);

    let thrown: unknown;
    try { throwClosingErrors(errors, 'disposing of the context'); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(AggregateError);
    const [item] = (thrown as AggregateError).errors as unknown[];
    expect(item).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    expect((thrown as AggregateError).message).toContain('EPERM');
    await rm(output.dir, { recursive: true, force: true });
  });

  it('leaves a directory the caller gave in place', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), PREFIX));
    const output = await opened(dir);

    await expect(closeWith(output)).resolves.toEqual([]);

    expect(rm).not.toHaveBeenCalled();
    await expect(stat(dir)).resolves.toBeDefined();
    await rm(dir, { recursive: true, force: true });
  });
});

describe('openWithOutput', () => {
  it('throws the opening failure, not the removal failure, when both happen', async () => {
    let made = '';
    vi.mocked(rm).mockImplementationOnce(async (dir) => { throw refused(String(dir)); });

    await expect(openWithOutput(undefined, PREFIX, async ({ dir }) => {
      made = dir;
      throw new Error('the engine never started');
    })).rejects.toThrow('the engine never started');

    expect(rm).toHaveBeenCalledWith(made, expect.objectContaining({ recursive: true }));
    await rm(made, { recursive: true, force: true });
  });
});
