import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdInstallLock } from '../../src/install-lock.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statSync: vi.fn(fs.statSync) };
});
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const dirs: string[] = [];
/** A lock path in a fresh directory. */
function tempLock(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-lock-'));
  dirs.push(dir);
  return path.join(dir, '.e2e-install.lock');
}
afterEach(() => {
  vi.mocked(statSync).mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const nsPath = '/proc/self/ns/pid';
/** This host and pid namespace, as a lock names them. */
const host = existsSync(nsPath) ? `${hostname()}/${readlinkSync(nsPath)}` : hostname();
/** What a lock held by `pid` on this host holds. */
const heldBy = (pid: number): string => `${host} ${pid} other`;
/** The pid of a process that has exited. */
const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Sets the file's times `seconds` from now. */
const age = (file: string, seconds: number): void => utimesSync(file, Date.now() / 1000 + seconds, Date.now() / 1000 + seconds);

/** Whether the lock is taken within 300 ms, and how often the wait was announced; `released` settles once it was taken and released. */
async function takesAtOnce(lockPath: string): Promise<{ taken: boolean; waits: number; released: Promise<void> }> {
  const state = { taken: false, waits: 0 };
  const released = holdInstallLock(lockPath, () => state.waits++).then((release) => {
    state.taken = true;
    release();
  });
  await sleep(300);
  return { ...state, released };
}

describe('holdInstallLock', () => {
  it('names its holder in the lock, and removes it on release', async () => {
    const lock = tempLock();
    let waits = 0;
    const release = await holdInstallLock(lock, () => waits++);
    expect(readFileSync(lock, 'utf8').split(' ').slice(0, 2)).toEqual([host, String(process.pid)]);
    release();
    expect(existsSync(lock)).toBe(false);
    expect(waits).toBe(0);
  });

  it.each([
    ['a running process', () => heldBy(process.pid)],
    ['another host', () => `elsewhere.example ${exitedPid()} other`],
  ])('waits for a fresh lock held by %s, and says so once', async (_holder, content) => {
    const lock = tempLock();
    writeFileSync(lock, content());
    const { taken, waits, released } = await takesAtOnce(lock);
    expect({ taken, waits }).toEqual({ taken: false, waits: 1 });
    rmSync(lock);
    await released;
    expect(existsSync(lock)).toBe(false);
  });

  it('takes over at once a lock whose holder exited', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    expect(await takesAtOnce(lock)).toMatchObject({ taken: true, waits: 0 });
  });

  it('takes over a lock gone untouched, whoever it names', async () => {
    const lock = tempLock();
    // Another host's holder that died, or a pid another program now has.
    writeFileSync(lock, heldBy(process.pid));
    age(lock, -60);
    expect((await takesAtOnce(lock)).taken).toBe(true);
  });

  it('never removes a lock another process created after the check', async () => {
    const lock = tempLock();
    writeFileSync(lock, '');
    age(lock, -60);
    // Between this process's stale check and its takeover, another process takes the stale lock over and holds a fresh one.
    vi.mocked(statSync).mockImplementationOnce(((target: string) => {
      const stats = realFs.statSync(target);
      realFs.rmSync(lock);
      realFs.writeFileSync(lock, heldBy(process.pid));
      return stats;
    }) as typeof statSync);
    const { taken, released } = await takesAtOnce(lock);
    expect(taken).toBe(false);
    expect(readFileSync(lock, 'utf8')).toBe(heldBy(process.pid));
    rmSync(lock);
    await released;
  });

  it('takes over the takeover turn of a waiter that exited during it', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    writeFileSync(`${lock}.break`, heldBy(exitedPid()));
    expect((await takesAtOnce(lock)).taken).toBe(true);
    expect(existsSync(`${lock}.break`)).toBe(false);
  });

  it('neither touches nor removes a lock a waiter took over from it', async () => {
    const lock = tempLock();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const release = await holdInstallLock(lock, () => undefined);
      // What a holder suspended past the stale bound finds when it resumes: the lock names the waiter that took it over.
      writeFileSync(lock, heldBy(exitedPid()));
      age(lock, -60);
      vi.advanceTimersByTime(3_000);
      expect(realFs.statSync(lock).mtimeMs).toBeLessThan(Date.now() - 50_000);
      release();
      expect(existsSync(lock)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a held lock fresh, so waiters never take it as untouched', async () => {
    const lock = tempLock();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const release = await holdInstallLock(lock, () => undefined);
      age(lock, -60);
      // A holder touches its lock several times within the stale bound.
      vi.advanceTimersByTime(3_000);
      expect(realFs.statSync(lock).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
      release();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
