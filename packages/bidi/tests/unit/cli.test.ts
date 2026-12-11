import { InfrastructureError } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { main, type InstallRequest } from '../../src/cli.ts';

/** Runs `e2e-bidi` with recorded output, a fake installer, and a fake system-dependency install that exits with `depsCode`. */
async function run(args: readonly string[], { depsCode = 0, fail, signal, onDeps }: { depsCode?: number; fail?: Error; signal?: AbortSignal; onDeps?: () => void } = {}) {
  const installed: InstallRequest[] = [];
  const deps: (readonly string[])[] = [];
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    installDeps: async (browsers) => {
      deps.push(browsers);
      onDeps?.();
      return depsCode;
    },
    install: async (request, log) => {
      if (fail !== undefined) throw fail;
      installed.push(request);
      log(`downloading ${request.browser}`);
      return `${request.browser} ${request.headed ? 'headed' : 'headless'} is installed`;
    },
  }, signal);
  return { code, installed, deps, stdout, stderr };
}

describe('e2e-bidi', () => {
  it('installs Chromium, its headless shell and full Chrome, when no browser is named', async () => {
    const result = await run(['install']);
    expect(result).toMatchObject({ code: 0, deps: [] });
    expect(result.installed).toEqual([
      { browser: 'chromium', headed: false },
      { browser: 'chromium', headed: true },
    ]);
    expect(result.stdout).toBe('downloading chromium\nchromium headless is installed\ndownloading chromium\nchromium headed is installed\n');
  });

  it('installs only the headless shell with --only-shell, and Firefox once', async () => {
    expect((await run(['install', 'firefox', '--only-shell', 'chromium', 'firefox'])).installed).toEqual([
      { browser: 'firefox', headed: false },
      { browser: 'chromium', headed: false },
    ]);
  });

  it('installs the system dependencies of the named browsers first with --with-deps', async () => {
    const result = await run(['install', 'chromium', 'firefox', '--with-deps']);
    expect(result).toMatchObject({ code: 0, deps: [['chromium', 'firefox']] });
    expect(result.installed).toHaveLength(3);
  });

  it('stops with the exit code of a failed system-dependency install, before any download', async () => {
    const result = await run(['install', '--with-deps'], { depsCode: 100 });
    expect(result).toMatchObject({ code: 100, installed: [] });
    expect(result.stderr).toContain('installing system dependencies failed (exit 100)');
  });

  it('prints why an install failed and exits 1, or 130 when it was cancelled', async () => {
    const failed = await run(['install', 'firefox'], { fail: new InfrastructureError('BROWSER_INSTALL_FAILED', 'Firefox 161.0.1 has SHA-256 0, expected 1') });
    expect(failed).toMatchObject({ code: 1, stderr: 'Firefox 161.0.1 has SHA-256 0, expected 1\n' });
    expect((await run(['install'], { fail: new InfrastructureError('CANCELLED', 'installing was cancelled') })).code).toBe(130);
  });

  it('downloads nothing after an interrupt that came while the system dependencies installed, and exits 130', async () => {
    const interrupted = new AbortController();
    const result = await run(['install', '--with-deps'], { signal: interrupted.signal, onDeps: () => interrupted.abort() });
    expect(result).toMatchObject({ code: 130, installed: [], stderr: 'installing was cancelled\n' });
  });

  it('skips system dependencies when already cancelled before --with-deps starts', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const result = await run(['install', '--with-deps'], { signal: aborted.signal });
    expect(result).toMatchObject({ code: 130, deps: [], installed: [], stderr: 'installing was cancelled\n' });
  });

  it.each([[['--help']], [['help']], [['install', 'firefox', '-h']]])('prints usage for %j without installing anything', async (args) => {
    const result = await run(args);
    expect(result).toMatchObject({ code: 0, installed: [], deps: [] });
    expect(result.stdout).toContain('Usage: npx @e2e-dev/bidi install [chromium|firefox ...] [--with-deps] [--only-shell]');
    expect(result.stdout).toContain('pnpm exec e2e-bidi install');
  });

  it.each([
    [[], 'missing command'],
    [['install-deps'], 'unknown command "install-deps"'],
    [['install', '--force'], 'unknown option "--force"'],
    [['install', 'webkit'], 'unknown browser "webkit"; expected one of chromium, firefox'],
  ])('rejects %j with exit code 2', async (args, message) => {
    const result = await run(args);
    expect(result).toMatchObject({ code: 2, installed: [], deps: [] });
    expect(result.stderr).toContain(message);
  });
});
