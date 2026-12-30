import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { placeFile } from '../internal/atomic-write.ts';
import { errorMessage } from '../internal/errors.ts';
import { sha256Hex } from '../internal/ids.ts';
import { sleep } from '../internal/time.ts';
import { parseReplay, type ParsedReplay } from './replay-file.ts';

const NAME_KEY_CHARS = 16;
const RECORDING_SUFFIX = '.replay.md';
export const LOCK_DIRECTORY = '.locks';

export const MAX_CACHE_WIRE_BYTES = 1_048_576;

const KEY_HASH = /^[a-f0-9]{64}$/u;
const RECORDING_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.([a-f0-9]{16})\.replay\.md$/u;
const LEGACY_FILE = /^(?:[a-f0-9]{64}\.json(?:\.[a-f0-9]{16}\.tmp)?|[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.yaml(?:\.[a-f0-9]{16}\.tmp)?)$/u;
const TEMPORARY_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.md\.[a-f0-9]{16}\.tmp$/u;

/** What `CacheStore.read` found: the recording's source text and the version a later write or delete is conditional on. */
export type CacheReadResult =
  | { readonly status: 'hit'; readonly source: string; readonly version: string }
  | { readonly status: 'miss' }
  | { readonly status: 'invalid'; readonly reason: string };

/** One recording to store: a readable name for a file, and the `.replay.md` recording's whole source. */
export interface CacheEntry {
  readonly name: string;
  readonly source: string;
}

/** The version a write or delete expects to replace: what `read` returned, or `null` when it found nothing. */
export interface CacheCondition {
  readonly expectedVersion: string | null;
}

/** Where the replay cache keeps its entries: the file store by default, or a host's own through `cache.store`. */
export interface CacheStore {
  readonly writable: boolean;
  /** Returns one recording and its version. The version must change on every write, even when the source is the same as before. */
  read(key: string): Promise<CacheReadResult>;
  /**
   * Stores one recording, only when the stored version is still
   * `expectedVersion`. The comparison and the write must be atomic. Returns
   * false, storing nothing, when another worker changed the entry first.
   * Throw when the write fails for any other reason.
   */
  write(key: string, entry: CacheEntry, condition: CacheCondition): Promise<boolean>;
  /**
   * Evicts one recording under the same condition as `write`. Returns false
   * when another worker changed the entry first. Without it, an entry that
   * stops working stays until a passing run replaces it.
   */
  delete?(key: string, condition: CacheCondition): Promise<boolean>;
}

export interface FileCacheStoreOptions {
  readonly directory: string;
  readonly maxBytes: number;
  readonly writable: boolean;
}

export interface StoredRecording {
  readonly name: string;
  readonly bytes: number;
  readonly read: ParsedReplay;
}

type Loaded =
  | { readonly source: string; readonly bytes: number; readonly version: string }
  | { readonly reason: string; readonly bytes: number };

export function storeFileKind(name: string): 'recording' | 'legacy' | 'temporary' | undefined {
  if (RECORDING_FILE.test(name)) return 'recording';
  if (LEGACY_FILE.test(name)) return 'legacy';
  if (TEMPORARY_FILE.test(name)) return 'temporary';
  return undefined;
}

function isMissing(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException).code === 'ENOENT';
}

export class FileCacheStore implements CacheStore {
  readonly writable: boolean;

  private readonly directory: string;
  private readonly maxBytes: number;

  constructor(options: FileCacheStoreOptions) {
    this.directory = options.directory;
    this.maxBytes = Math.min(options.maxBytes, MAX_CACHE_WIRE_BYTES);
    this.writable = options.writable;
  }

  async read(key: string): Promise<CacheReadResult> {
    if (!KEY_HASH.test(key)) return { status: 'invalid', reason: 'the key is not a SHA-256 digest' };
    const names = await this.namesFor(key);
    if (names.length > 1) return { status: 'invalid', reason: `${names.length} recordings share this key: ${names.join(', ')}` };
    if (names[0] === undefined) return { status: 'miss' };
    const loaded = await this.load(names[0]);
    if (loaded === undefined) return { status: 'miss' };
    return 'reason' in loaded ? { status: 'invalid', reason: loaded.reason } : { status: 'hit', source: loaded.source, version: loaded.version };
  }

  async write(key: string, entry: CacheEntry, { expectedVersion }: CacheCondition): Promise<boolean> {
    if (!this.writable || !KEY_HASH.test(key)) return false;
    const bytes = Buffer.byteLength(entry.source, 'utf8');
    if (bytes > this.maxBytes) throw new Error(`the recording is ${bytes} bytes, over the ${this.maxBytes}-byte limit`);
    await mkdir(this.directory, { recursive: true });
    return this.exclusively(key, async (holds) => {
      const current = await this.current(key);
      if (current === undefined || current.version !== expectedVersion) return false;
      const file = join(this.directory, current.name ?? `${entry.name}.${key.slice(0, NAME_KEY_CHARS)}${RECORDING_SUFFIX}`);
      return placeFile(file, entry.source, { mode: 0o600 }, async (temporary) => {
        if ((await this.current(key))?.version !== expectedVersion || !(await holds())) return false;
        if (expectedVersion === null) return create(temporary, file);
        await rename(temporary, file);
        return true;
      });
    });
  }

  async delete(key: string, { expectedVersion }: CacheCondition): Promise<boolean> {
    if (!this.writable || !KEY_HASH.test(key) || expectedVersion === null) return false;
    return this.exclusively(key, async (holds) => {
      const current = await this.current(key);
      if (current?.name === undefined || current.version !== expectedVersion || !(await holds())) return false;
      await unlink(join(this.directory, current.name));
      return true;
    });
  }

  async recordings(): Promise<StoredRecording[]> {
    const heads = new Map<string, string[]>();
    for (const name of (await this.names()).toSorted()) {
      const head = RECORDING_FILE.exec(name)?.[1];
      if (head === undefined) continue;
      const twins = heads.get(head);
      if (twins === undefined) heads.set(head, [name]);
      else twins.push(name);
    }
    const recordings: StoredRecording[] = [];
    for (const [head, names] of heads) {
      for (const name of names) {
        const loaded = await this.load(name);
        if (loaded !== undefined) recordings.push({ name, bytes: loaded.bytes, read: listed(head, names, loaded) });
      }
    }
    return recordings;
  }

  private async current(key: string): Promise<{ readonly name: string | undefined; readonly version: string | null } | undefined> {
    const names = await this.namesFor(key);
    if (names.length > 1) return undefined;
    if (names[0] === undefined) return { name: undefined, version: null };
    const loaded = await this.load(names[0]);
    if (loaded === undefined) return { name: undefined, version: null };
    if ('reason' in loaded) throw new Error(loaded.reason);
    return { name: names[0], version: loaded.version };
  }

  private async exclusively<T>(key: string, body: (holds: () => Promise<boolean>) => Promise<T>): Promise<T> {
    const { holds, release } = await acquire(join(this.directory, LOCK_DIRECTORY, `${key}.lock`));
    try {
      return await body(holds);
    } finally {
      await release();
    }
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.directory);
    } catch (cause) {
      if (isMissing(cause)) return [];
      throw cause;
    }
  }

  private async namesFor(key: string): Promise<string[]> {
    const head = key.slice(0, NAME_KEY_CHARS);
    return (await this.names()).filter((name) => RECORDING_FILE.exec(name)?.[1] === head).toSorted();
  }

  private async load(name: string): Promise<Loaded | undefined> {
    let bytes = 0;
    try {
      await using file = await open(join(this.directory, name), 'r');
      const { size, ino, ctimeNs } = await file.stat({ bigint: true });
      bytes = Number(size);
      if (bytes > this.maxBytes) return { reason: `${name} is ${bytes} bytes, over the ${this.maxBytes}-byte limit`, bytes };
      const source = await file.readFile('utf8');
      return { source, bytes, version: `${sha256Hex(source)}.${String(ino)}.${String(ctimeNs)}` };
    } catch (cause) {
      if (isMissing(cause)) return undefined;
      return { reason: `${name} is unreadable: ${errorMessage(cause)}`, bytes };
    }
  }
}

function listed(head: string, names: readonly string[], loaded: Loaded): ParsedReplay {
  const invalid = (reason: string): ParsedReplay => ({ status: 'invalid', reason, edited: true });
  if (names.length > 1) return invalid(`${names.length} recordings share this key: ${names.join(', ')}`);
  if ('reason' in loaded) return invalid(loaded.reason);
  const read = parseReplay(loaded.source);
  if (read.status === 'invalid' || read.recording.key.startsWith(head)) return read;
  return { status: 'invalid', reason: 'the header belongs to another step', key: read.recording.key, edited: read.edited };
}

const LOCK_POLL_MS = 10;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

const LINKS_UNSUPPORTED: ReadonlySet<string | undefined> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);

async function create(temporary: string, file: string): Promise<boolean> {
  try {
    await link(temporary, file);
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    if (code === 'EEXIST') return false;
    if (!LINKS_UNSUPPORTED.has(code)) throw cause;
    await rename(temporary, file);
  }
  return true;
}

interface HeldLock {
  readonly holds: () => Promise<boolean>;
  readonly release: () => Promise<void>;
}

async function acquire(lock: string): Promise<HeldLock> {
  const token = randomUUID();
  const owns = async (): Promise<boolean> => (await readFile(lock, 'utf8').catch(() => undefined)) === token;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, token, { flag: 'wx', mode: 0o600 });
      return {
        holds: async () => {
          if (!(await owns())) return false;
          const now = new Date();
          await utimes(lock, now, now).catch(() => undefined);
          return owns();
        },
        release: async () => {
          if (await owns()) await unlink(lock).catch(() => undefined);
          await rmdir(dirname(lock)).catch(() => undefined);
        },
      };
    } catch (cause) {
      if (isMissing(cause)) {
        await mkdir(dirname(lock), { recursive: true });
        continue;
      }
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
    if ((await isStale(lock)) && (await takeAway(lock))) continue;
    if (Date.now() > deadline) throw new Error(`another process holds the replay cache lock ${lock}`);
    await sleep(LOCK_POLL_MS);
  }
}

async function isStale(lock: string): Promise<boolean> {
  const held = await stat(lock).catch(() => undefined);
  return held !== undefined && Date.now() - held.mtimeMs > LOCK_STALE_MS;
}

async function takeAway(lock: string): Promise<boolean> {
  const guard = `${lock}.steal`;
  try {
    await writeFile(guard, '', { flag: 'wx', mode: 0o600 });
  } catch {
    if (await isStale(guard)) await unlink(guard).catch(() => undefined);
    return false;
  }
  const taken = `${lock}.${randomUUID()}`;
  try {
    if (!(await isStale(lock))) return true;
    await rename(lock, taken);
    if (!(await isStale(taken))) await link(taken, lock);
    return true;
  } catch {
    return false;
  } finally {
    await unlink(taken).catch(() => undefined);
    await unlink(guard).catch(() => undefined);
  }
}
