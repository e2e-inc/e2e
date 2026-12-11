import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InfrastructureError } from '@e2e-dev/core/engine';
import { explainLaunchFailure, missingHostLibraries, missingLibrariesMessage, withLibraryCheck } from '../../src/install/host-libraries.ts';

const LISTING = [
  '\tlinux-vdso.so.1 (0x0000ffff9d0f2000)',
  '\tlibdl.so.2 => /lib/aarch64-linux-gnu/libdl.so.2 (0x0000ffff8f6a0000)',
  '\tlibglib-2.0.so.0 => not found',
  '\tlibnss3.so => not found',
  '\t/lib/ld-linux-aarch64.so.1 (0x0000ffff9d0b5000)',
  '',
].join('\n');

describe('missingHostLibraries', () => {
  let directory: string;
  let executable: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-host-libraries-'));
    executable = path.join(directory, 'chrome-headless-shell');
    for (const name of ['chrome-headless-shell', 'libEGL.so', 'libvulkan.so.1', 'icudtl.dat']) writeFileSync(path.join(directory, name), '');
    mkdirSync(path.join(directory, 'locales.so'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('asks ldd about the executable and the libraries beside it for a bundled build, once per missing name', async () => {
    const asked: Array<{ file: string; searchPath: string | undefined }> = [];
    const missing = await missingHostLibraries(executable, { LD_LIBRARY_PATH: '/opt/lib' }, {
      platform: 'linux',
      includeSiblings: true,
      ldd: async (file, env) => {
        asked.push({ file: path.basename(file), searchPath: env['LD_LIBRARY_PATH'] });
        return path.basename(file) === 'libEGL.so' ? '\tlibnss3.so => not found\n\tlibX11.so.6 => not found\n' : LISTING;
      },
    });
    expect(asked.map((ask) => ask.file).toSorted()).toEqual(['chrome-headless-shell', 'libEGL.so', 'libvulkan.so.1']);
    expect(new Set(asked.map((ask) => ask.searchPath))).toEqual(new Set(['/opt/lib:$ORIGIN']));
    expect(missing.toSorted()).toEqual(['libX11.so.6', 'libglib-2.0.so.0', 'libnss3.so']);
  });

  it('does not scan sibling .so files for a custom executablePath when includeSiblings is not set', async () => {
    const asked: string[] = [];
    const missing = await missingHostLibraries(executable, {}, {
      platform: 'linux',
      ldd: async (file) => {
        asked.push(path.basename(file));
        return path.basename(file) === 'libEGL.so' ? '\tlibplugin-missing.so.1 => not found\n' : '';
      },
    });
    expect(asked).toEqual(['chrome-headless-shell']);
    expect(missing).toEqual([]);
  });

  it('names only the libraries a listing marks not found', async () => {
    const listed = (listing: string) => missingHostLibraries(executable, {}, { platform: 'linux', ldd: async (file) => (file === executable ? listing : '') });
    expect(await listed(LISTING)).toEqual(['libglib-2.0.so.0', 'libnss3.so']);
    expect(await listed('\tnot a dynamic executable\n')).toEqual([]);
  });

  it('searches the directory of the file alone when the environment names no path', async () => {
    for (const env of [{}, { LD_LIBRARY_PATH: '' }]) {
      const searchPaths = new Set<string | undefined>();
      await missingHostLibraries(executable, env, {
        platform: 'linux',
        ldd: async (_file, lddEnv) => {
          searchPaths.add(lddEnv['LD_LIBRARY_PATH']);
          return '';
        },
      });
      expect(searchPaths).toEqual(new Set(['$ORIGIN']));
    }
  });

  describe('with an ldd on the PATH', () => {
    let bin: string;

    /** Puts `script` on the PATH as `ldd`; resolves to the environment that finds it. */
    const withLdd = (script: string): NodeJS.ProcessEnv => {
      writeFileSync(path.join(bin, 'ldd'), `#!/bin/sh\n${script}\n`);
      chmodSync(path.join(bin, 'ldd'), 0o755);
      return { PATH: bin };
    };

    beforeEach(() => {
      bin = mkdtempSync(path.join(tmpdir(), 'e2e-host-libraries-bin-'));
    });

    afterEach(() => {
      rmSync(bin, { recursive: true, force: true });
    });

    it.skipIf(process.platform === 'win32')('reads what ldd prints for each file, with the search path it was given', async () => {
      const env = withLdd('printf "\\tlib%s.so => not found\\n" "${1##*/}"\nprintf "\\t%s => not found\\n" "$LD_LIBRARY_PATH"');
      const missing = await missingHostLibraries(executable, { ...env, LD_LIBRARY_PATH: '/opt/lib' }, { platform: 'linux', includeSiblings: true });
      expect(missing.toSorted()).toEqual(['/opt/lib:$ORIGIN', 'libchrome-headless-shell.so', 'liblibEGL.so.so', 'liblibvulkan.so.1.so']);
    });

    it.skipIf(process.platform === 'win32')('reports nothing from an ldd that fails', async () => {
      const env = withLdd('printf "\\tlibnss3.so => not found\\n"\nexit 1');
      expect(await missingHostLibraries(executable, env, { platform: 'linux' })).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')('kills an ldd that outlives its time or the signal, with the loader it started, and reports nothing', async () => {
      const loader = path.join(bin, 'loader.pid');
      // As the real ldd does, the script waits on a child of its own.
      const env = withLdd(`printf "\\tlibnss3.so => not found\\n"\n/bin/sleep 30 &\necho $! > ${loader}\nwait`);
      // A kill between the redirect and the echo leaves the file empty, and `Number('')` is pid 0: our own process group.
      const alive = (): boolean => {
        try {
          const pid = Number(readFileSync(loader, 'utf8'));
          if (!Number.isInteger(pid) || pid <= 0) return false;
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const stopped = async (probe: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
        rmSync(loader, { force: true });
        expect(await missingHostLibraries(executable, env, { platform: 'linux', ...probe })).toEqual([]);
        if (probe.signal?.aborted !== true) expect(existsSync(loader)).toBe(true);
        await expect.poll(alive).toBe(false);
      };
      const started = Date.now();
      await stopped({ timeoutMs: 300 });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      await stopped({ signal: controller.signal });
      await stopped({ signal: controller.signal });
      expect(Date.now() - started).toBeLessThan(4_000);
    });
  });

  it('reports nothing when ldd is absent or cannot read the file', async () => {
    expect(await missingHostLibraries(executable, {}, { platform: 'linux', ldd: async () => undefined })).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('resolves every library of a binary that runs here with the host ldd', async () => {
    expect(await missingHostLibraries(process.execPath, process.env)).toEqual([]);
  });

  it('never runs ldd off Linux', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const missing = await missingHostLibraries(executable, {}, {
        platform,
        ldd: async () => {
          throw new Error('ldd ran');
        },
      });
      expect(missing).toEqual([]);
    }
  });
});

describe('missingLibrariesMessage', () => {
  it('lists the first five libraries and counts the rest', () => {
    const libraries = ['a.so', 'b.so', 'c.so', 'd.so', 'e.so', 'f.so', 'g.so'];
    expect(missingLibrariesMessage('firefox', libraries)).toBe(
      'firefox cannot launch: 7 system libraries are missing (a.so, b.so, c.so, d.so, e.so and 2 more); run "npx @e2e-dev/bidi install firefox --with-deps" (pnpm: "pnpm exec e2e-bidi install firefox --with-deps")',
    );
    expect(missingLibrariesMessage('chromium', ['libnss3.so'])).toBe(
      'chromium cannot launch: a system library is missing (libnss3.so); run "npx @e2e-dev/bidi install chromium --with-deps" (pnpm: "pnpm exec e2e-bidi install chromium --with-deps")',
    );
  });
});

describe('withLibraryCheck', () => {
  const passed = { id: 'browser', status: 'pass', message: 'firefox at /opt/firefox' } as const;

  it('fails a present browser whose libraries do not resolve, and passes one whose do', async () => {
    const missing = await withLibraryCheck(passed, 'firefox', '/opt/firefox/firefox', {}, { platform: 'linux', ldd: async () => '\tlibgtk-3.so.0 => not found\n' });
    expect(missing).toEqual({ id: 'browser', status: 'fail', message: expect.stringContaining('firefox cannot launch: a system library is missing (libgtk-3.so.0)') });
    expect(await withLibraryCheck(passed, 'firefox', '/opt/firefox/firefox', {}, { platform: 'linux', ldd: async () => '' })).toBe(passed);
    expect(await withLibraryCheck(passed, 'firefox', '/opt/firefox/firefox', {}, { platform: 'darwin' })).toBe(passed);
  });

  it('ignores unrelated sibling .so files when checking a custom executablePath', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-custom-exec-'));
    try {
      const custom = path.join(directory, 'firefox');
      writeFileSync(custom, '');
      writeFileSync(path.join(directory, 'libunrelated-plugin.so'), '');
      const asked: string[] = [];
      const result = await withLibraryCheck(passed, 'firefox', custom, {}, {
        platform: 'linux',
        ldd: async (file) => {
          asked.push(path.basename(file));
          return path.basename(file) === 'libunrelated-plugin.so' ? '\tliboptional.so.0 => not found\n' : '';
        },
      });
      expect(asked).toEqual(['firefox']);
      expect(result).toBe(passed);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('explainLaunchFailure', () => {
  const failed = new InfrastructureError('BROWSER_LAUNCH_FAILED', 'chromium exited before it listened (code 127)');
  const notFound = { platform: 'linux', ldd: async () => '\tlibnss3.so => not found\n' } as const;

  it('names the missing libraries first and keeps the launch error', async () => {
    const explained = await explainLaunchFailure(failed, 'chromium', '/opt/chrome/chrome', {}, notFound);
    expect(explained).toMatchObject({ code: 'BROWSER_LAUNCH_FAILED', category: 'infrastructure', cause: failed });
    expect((explained as Error).message).toBe(
      `${missingLibrariesMessage('chromium', ['libnss3.so'])}\nlaunch error: chromium exited before it listened (code 127)`,
    );
  });

  it('returns the error as it is when nothing is missing, off Linux, for another error, and once cancelled', async () => {
    expect(await explainLaunchFailure(failed, 'chromium', '/opt/chrome/chrome', {}, { platform: 'linux', ldd: async () => '' })).toBe(failed);
    expect(await explainLaunchFailure(failed, 'chromium', '/opt/chrome/chrome', {}, { ...notFound, platform: 'darwin' })).toBe(failed);
    const other = new InfrastructureError('CANCELLED', 'browser launch was cancelled');
    expect(await explainLaunchFailure(other, 'chromium', '/opt/chrome/chrome', {}, notFound)).toBe(other);
    const plain = new Error('boom');
    expect(await explainLaunchFailure(plain, 'chromium', '/opt/chrome/chrome', {}, notFound)).toBe(plain);
    expect(await explainLaunchFailure(failed, 'chromium', '/opt/chrome/chrome', {}, { ...notFound, signal: AbortSignal.abort() })).toBe(failed);
  });
});
