import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';

// No ffmpeg on this machine's PATH encodes VP9, so the engine downloads its own.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn((_cmd: string, _args: readonly string[], _opts: unknown, cb: (error: Error | null, stdout: string) => void) => {
    cb(new Error('not found'), '');
  }),
}));

const cache = mkdtempSync(path.join(tmpdir(), 'bidi-ffmpeg-'));
afterAll(() => {
  rmSync(cache, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ensureFfmpeg', () => {
  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))(
    'lets a caller that is cancelled stop waiting without ending the download another caller waits on',
    async () => {
      let fetchSignal: AbortSignal | undefined;
      let answer: (response: Response) => void = () => undefined;
      const fetch = vi.fn((_url: string, init: RequestInit) => {
        fetchSignal = init.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      });
      vi.stubGlobal('fetch', fetch);
      const env = { E2E_BIDI_BROWSERS_PATH: cache };
      const first = new AbortController();
      const cancelled = ensureFfmpeg(env, first.signal);
      let otherSettled = false;
      const other = ensureFfmpeg(env, new AbortController().signal).finally(() => {
        otherSettled = true;
      });
      other.catch(() => undefined);
      await vi.waitFor(() => expect(fetchSignal).toBeDefined());
      first.abort();
      await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchSignal?.aborted).toBe(false);
      expect(otherSettled).toBe(false);
      answer(new Response('not the pinned build'));
      await expect(other).rejects.toMatchObject({ code: 'BROWSER_INSTALL_FAILED', message: expect.stringContaining('SHA-256') });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});
