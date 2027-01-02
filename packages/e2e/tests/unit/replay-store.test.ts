import fs, { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseReplay } from '@e2e-dev/core/lib/cache/replay-file';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import { replaySource } from '../helpers/replay-files.ts';

const KEY = 'a'.repeat(64);
const NAME = 'billing-upgrades-the-plan';
const FILE = `${NAME}.${'a'.repeat(16)}.replay.md`;
const entry = (summary?: string) => ({ name: NAME, source: replaySource(summary === undefined ? {} : { summary }) });
const NEW = { expectedVersion: null };

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeStore({ maxBytes = MAX_CACHE_WIRE_BYTES, writable = true } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-replay-store-'));
  directories.push(directory);
  return { directory, store: new FileCacheStore({ directory, maxBytes, writable }) };
}

const recordingsIn = async (directory: string): Promise<string[]> => (await readdir(directory)).filter((name) => name !== '.locks');
const lockOf = (directory: string): string => path.join(directory, '.locks', `${KEY}.lock`);

async function versionOf(store: FileCacheStore): Promise<string> {
  const read = await store.read(KEY);
  if (read.status !== 'hit') throw new Error(`expected a stored recording, found ${read.status}`);
  return read.version;
}

describe('FileCacheStore', () => {
  it('stores the module as one file named for its test and key', async () => {
    const { directory, store } = await makeStore();
    expect(await store.write(KEY, entry(), NEW)).toBe(true);
    expect(await recordingsIn(directory)).toEqual([FILE]);
    expect(await readFile(path.join(directory, FILE), 'utf8')).toBe(entry().source);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', source: entry().source });
  });

  it('lets exactly one of many workers that read the same version replace it', async () => {
    const { directory } = await makeStore();
    const workers = Array.from({ length: 8 }, () => new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true }));
    const created = await Promise.all(workers.map((worker, index) => worker.write(KEY, entry(`created by ${String(index)}`), NEW)));
    expect(created.filter(Boolean)).toHaveLength(1);

    const expectedVersion = await versionOf(workers[0]!);
    const settled = await Promise.all(workers.map((worker, index) =>
      index % 2 === 0 ? worker.delete(KEY, { expectedVersion }) : worker.write(KEY, entry(`replaced by ${String(index)}`), { expectedVersion })));
    expect(settled.filter(Boolean)).toHaveLength(1);
    expect((await readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('lets exactly one of many workers take over the lock of a worker that died', async () => {
    const { directory } = await makeStore();
    const lock = lockOf(directory);
    const died = new Date(Date.now() - 60_000);
    for (let round = 0; round < 10; round += 1) {
      await fs.mkdir(path.dirname(lock), { recursive: true });
      await writeFile(lock, 'dead');
      await fs.utimes(lock, died, died);
      const workers = Array.from({ length: 8 }, () => new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true }));
      const read = await workers[0]!.read(KEY);
      const expectedVersion = read.status === 'hit' ? read.version : null;
      const written = await Promise.all(workers.map((worker, index) => worker.write(KEY, entry(`round ${String(round)} by ${String(index)}`), { expectedVersion })));
      expect(written.filter(Boolean)).toHaveLength(1);
    }
    expect(await recordingsIn(directory)).toEqual([FILE]);
    expect(await readdir(path.dirname(lock))).toEqual([]);
  });

  it.each([
    { does: 'creates', at: 'writeFile' },
    { does: 'creates', at: 'link' },
    { does: 'replaces', at: 'writeFile' },
  ] as const)('refuses a worker that $does a recording but was suspended at $at until another took its lock and wrote', async ({ does, at }) => {
    const { directory, store } = await makeStore();
    if (does === 'replaces') await store.write(KEY, entry('first'), NEW);
    const condition = does === 'replaces' ? { expectedVersion: await versionOf(store) } : NEW;
    const overtake = async () => {
      const long = new Date(Date.now() - 60_000);
      await fs.utimes(lockOf(directory), long, long);
      expect(await new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true }).write(KEY, entry('newer'), condition)).toBe(true);
    };
    const real = fs[at] as (...args: unknown[]) => Promise<void>;
    let suspended = false;
    const spy = vi.spyOn(fs, at).mockImplementation(async (...args: unknown[]) => {
      if (!suspended && String(args[0]).endsWith('.tmp')) {
        suspended = true;
        await overtake();
      }
      return real(...args);
    });
    syncBuiltinESMExports();
    try {
      expect(await store.write(KEY, entry('late'), condition)).toBe(false);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(suspended).toBe(true);
    expect(await recordingsIn(directory)).toEqual([FILE]);
    expect(await store.read(KEY)).toMatchObject({ source: entry('newer').source });
  });

  it('makes a worker with another TMPDIR wait for the write in progress, then refuses its older version', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, entry('first'), NEW);
    const condition = { expectedVersion: await versionOf(store) };
    const { rename: place, writeFile: put } = fs;
    let blocked = (): void => undefined;
    const contended = new Promise<void>((resolve) => {
      blocked = resolve;
    });
    let second: Promise<boolean> | undefined;
    const writes = vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof put>) => {
      await put(...args).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === 'EEXIST') blocked();
        throw cause;
      });
    }) as typeof put);
    const places = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (second === undefined) {
        vi.stubEnv('TMPDIR', await mkdtemp(path.join(directory, '..', 'e2e-other-tmp-')));
        directories.push(process.env['TMPDIR']!);
        second = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true }).write(KEY, entry('second'), condition);
        await Promise.race([second, contended]);
      }
      await place(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect(await store.write(KEY, entry('winner'), condition)).toBe(true);
      expect(await second).toBe(false);
    } finally {
      writes.mockRestore();
      places.mockRestore();
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
    }
    expect(await store.read(KEY)).toMatchObject({ source: entry('winner').source });
  });

  it('refuses a write or delete that is based on a version since replaced', async () => {
    const { store } = await makeStore();
    await store.write(KEY, entry('first'), NEW);
    const stale = { expectedVersion: await versionOf(store) };
    await store.write(KEY, entry('second'), stale);

    expect(await store.write(KEY, entry('late'), stale)).toBe(false);
    expect(await store.write(KEY, entry('late'), NEW)).toBe(false);
    expect(await store.delete(KEY, stale)).toBe(false);
    expect(await store.read(KEY)).toMatchObject({ source: entry('second').source });

    expect(await store.delete(KEY, { expectedVersion: await versionOf(store) })).toBe(true);
    expect(await store.read(KEY)).toEqual({ status: 'miss' });
  });

  it('refuses a version whose recording was deleted and written again with the same text', async () => {
    const { store } = await makeStore();
    await store.write(KEY, entry(), NEW);
    const expectedVersion = await versionOf(store);
    await store.delete(KEY, { expectedVersion });
    await store.write(KEY, entry(), NEW);

    expect(await store.delete(KEY, { expectedVersion })).toBe(false);
    expect(await store.write(KEY, entry('stale'), { expectedVersion })).toBe(false);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', source: entry().source });
  });

  it('refuses a key that is not a digest, so no key reaches a path', async () => {
    const { directory, store } = await makeStore();
    expect((await store.read('../escape')).status).toBe('invalid');
    expect(await store.write('../escape', entry(), NEW)).toBe(false);
    expect(await store.delete('../escape', { expectedVersion: 'any' })).toBe(false);
    expect(await recordingsIn(directory)).toEqual([]);
  });

  it('never replays, overwrites, or evicts while two files share the key', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, entry(), NEW);
    const expectedVersion = await versionOf(store);
    await fs.copyFile(path.join(directory, FILE), path.join(directory, `another-${FILE}`));

    expect((await store.read(KEY)).status).toBe('invalid');
    expect((await store.recordings()).map(({ read }) => read.status)).toEqual(['invalid', 'invalid']);
    expect(await store.write(KEY, entry('again'), { expectedVersion })).toBe(false);
    expect(await store.delete(KEY, { expectedVersion })).toBe(false);
    expect((await recordingsIn(directory)).toSorted()).toEqual([`another-${FILE}`, FILE]);
  });

  it('keeps the stored recording when replacing it fails', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, entry('kept'), NEW);
    const condition = { expectedVersion: await versionOf(store) };
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    syncBuiltinESMExports();
    try {
      await expect(store.write(KEY, entry('lost'), condition)).rejects.toThrow('busy');
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await recordingsIn(directory)).toEqual([FILE]);
    expect(await store.read(KEY)).toMatchObject({ source: entry('kept').source });
  });

  it('lists a recording whose name and header disagree on the key as invalid', async () => {
    const { directory, store } = await makeStore();
    await writeFile(path.join(directory, `${NAME}.${'b'.repeat(16)}.replay.md`), entry().source);
    expect((await store.recordings()).map(({ read }) => read)).toMatchObject([{ status: 'invalid', reason: 'the header belongs to another step', edited: false }]);
  });

  it('neither reads nor writes a recording over its byte cap', async () => {
    const { directory, store } = await makeStore({ maxBytes: 64 });
    await expect(store.write(KEY, entry(), NEW)).rejects.toThrow('64-byte limit');
    await writeFile(path.join(directory, FILE), entry().source);
    expect(await store.read(KEY)).toMatchObject({ status: 'invalid', reason: expect.stringContaining('64-byte limit') });
  });

  it('changes nothing when it is not writable', async () => {
    const { directory, store } = await makeStore({ writable: false });
    expect(await store.write(KEY, entry(), NEW)).toBe(false);
    await writeFile(path.join(directory, FILE), entry().source);
    expect(await store.delete(KEY, { expectedVersion: await versionOf(store) })).toBe(false);
    expect(await recordingsIn(directory)).toEqual([FILE]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rejects, rather than reports an eviction, when the directory denies deletion', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, entry(), NEW);
    const expectedVersion = await versionOf(store);
    await chmod(directory, 0o500);
    try {
      await expect(store.delete(KEY, { expectedVersion })).rejects.toThrow('EACCES');
      expect(await recordingsIn(directory)).toEqual([FILE]);
    } finally {
      await chmod(directory, 0o700);
    }
  });
});

describe('a .replay.md file', () => {
  it('counts a changed body as an edit, and line endings a checkout converted as none', () => {
    const source = replaySource();
    expect(parseReplay(source)).toMatchObject({ status: 'hit', edited: false });
    expect(parseReplay(`${source.replaceAll('\n', '\r\n')}\r\n`)).toMatchObject({ status: 'hit', edited: false });
    expect(parseReplay(source.replace("'Upgrade'", "'Upgrade now'"))).toMatchObject({ status: 'hit', edited: true });
    expect(parseReplay(source.replace(/^checksum.*\n/mu, ''))).toMatchObject({ edited: true });
  });

  it('is not edited by a formatter', () => {
    const source = replaySource({ test: "tests/a.e2e.ts::says 'hi': now", summary: "It's done: \"ok\"", body: `const row = screen.getByRole('row', { name: 'It\\'s "Mug  2"', exact: true }); // the  row
for (let i = 0; i < count; ++i) { await row.tap({timeout:5}); }
await expect(row).toHaveText(/a  b/, { timeout: 60_000 }); await expect(row).toHaveText(\`a  \${count+1}\`);` });
    const formatted = source
      .replace(/^test: .*$/mu, `test: 'tests/a.e2e.ts::says ''hi'': now'`)
      .replace(/^summary: .*$/mu, `summary:\n  'It''s done:\n  "ok"'`)
      .replace(/```js\n[\s\S]*$/u, `\`\`\`js
const row = screen.getByRole("row", {
  name: 'It\\'s "Mug  2"',
  exact: true,
}); // the row
for (
  let i = 0;
  i < count;
  ++i
) {
  await row.tap({ timeout: 5 });
}
await expect(row).toHaveText(/a  b/, { timeout: 60_000 });
await expect(row).toHaveText(\`a  \${count + 1}\`);
\`\`\`
`);
    expect(formatted).not.toBe(source);
    expect(parseReplay(formatted)).toMatchObject({ status: 'hit', edited: false, recording: { test: "tests/a.e2e.ts::says 'hi': now", summary: "It's done: \"ok\"" } });
  });

  it('is not edited by a formatter that drops the semicolons', () => {
    const source = replaySource({ body: `const row = screen.getByRole('row');
for (let i = 0; i < count; i++) { await row.tap(); }
if (count > 1) { await Promise.all([row.tap()]); }
await row.tap();
['a', 'b'].forEach(press);
(await row.all()).at(0);
await expect(row).toHaveText('a; b');` });
    const formatted = source.replace(/```js\n[\s\S]*$/u, `\`\`\`js
const row = screen.getByRole('row')
for (let i = 0; i < count; i++) {
  await row.tap()
}
if (count > 1) {
  await Promise.all([row.tap()])
}
await row.tap()
;['a', 'b'].forEach(press)
;(await row.all()).at(0)
await expect(row).toHaveText('a; b')
\`\`\`
`);
    expect(formatted).not.toBe(source);
    expect(parseReplay(formatted)).toMatchObject({ status: 'hit', edited: false });
  });

  const CODE = "const row = screen.getByRole('row', 'Mug  2');\nif (count > 1) { await row.tap({ timeout: 5 }); }\nawait expect(row).toHaveText(`a  ${count + 1}`); // the total\nlet a = [,]\n++b;\n// off\nawait row.press('a');";

  it.each([
    ['a name', 'row.tap', 'row.press'],
    ['a space in a string', 'Mug  2', 'Mug 2'],
    ['a string that becomes a name', "'Mug  2'", 'Mug'],
    ['a space in a template', '`a  ', '`a '],
    ['a number', 'timeout: 5', 'timeout: 50'],
    ['an operator', 'count + 1', 'count - 1'],
    ['a comment', 'the total', 'the sum'],
    ['an added statement', 'if (count', 'await row.tap();\nif (count'],
    ['a removed statement', 'await row.tap({ timeout: 5 });', ''],
    ['a hole in a list', '[,]', '[]'],
    ['a semicolon that splits a call', 'row.press(', 'row.press;('],
    ['a semicolon that empties a condition', '(count > 1) {', '(count > 1); {'],
    ['a line break that ends a statement', ']\n++b', '] ++b'],
    ['a line break that ends a comment', '// off\n', '// off '],
  ])('is edited by %s', (_what, from, to) => {
    const source = replaySource({ body: CODE });
    expect(source).toContain(from);
    expect(parseReplay(source.replace(from, to))).toMatchObject({ status: 'hit', edited: true });
  });

  it.each([
    ['<!-- off\nawait row.tap();', '<!-- off await row.tap();'],
    ['let n = m\n--> 0; await row.tap();', 'let n = m --> 0; await row.tap();'],
    ['// off\rawait row.tap();', '// off await row.tap();'],
    ['// off\u2028await row.tap();', '// off await row.tap();'],
  ])('is edited by a line break that turns code into a comment: %j', (body, changed) => {
    const source = replaySource({ body });
    expect(parseReplay(source)).toMatchObject({ edited: false });
    expect(parseReplay(source.replace(body, () => changed))).toMatchObject({ status: 'hit', edited: true });
  });

  it('holds code that has a fence of its own, and refuses text after its code', () => {
    const body = 'await field.fill(`\n```js\nx\n````\n`);';
    const source = replaySource({ body });
    expect(source).toContain('\n\n`````js\nawait');
    expect(parseReplay(source)).toMatchObject({ status: 'hit', edited: false, recording: { body } });
    expect(parseReplay(source.replaceAll('`````', '```'))).toMatchObject({ status: 'invalid', edited: true });
    expect(parseReplay(`${source}\nawait screen.back();\n`)).toMatchObject({ status: 'invalid', edited: true });
  });

  it('keeps any title and summary on one line of its header, and says where its code starts', () => {
    const text = ' said "yes" at C:\\new\n---\u2028\u0007 \ud800: ok ';
    const source = replaySource({ summary: text, test: text, recordedBy: { provider: 'gateway', model: 'openai/gpt-6' } });
    const parsed = parseReplay(source);
    expect(parsed).toMatchObject({ status: 'hit', edited: false, recording: { summary: text, test: text, recordedBy: { provider: 'gateway', model: 'openai/gpt-6' } } });
    expect(source.split('\n')[parsed.status === 'hit' ? parsed.firstLine - 1 : 0]).toMatch(/^await screen/u);
    expect(source).toMatch(/^---\n(?:[a-z-]+: .+\n)+---\n\n```js\nawait screen/u);
    expect(replaySource()).not.toMatch(/^(?:provider|model):/mu);
  });

  it.each([
    ['no header', (source: string) => source.slice(source.indexOf('\n') + 1)],
    ['a header that never ends', (source: string) => source.replace('\n---\n', '\n')],
    ['a format it does not know', (source: string) => source.replace('replay-1', 'replay-2')],
    ['a language it does not know', (source: string) => source.replace('```js', '```py')],
    ['no code block', (source: string) => source.replace('```js', '')],
    ['a code block that never ends', (source: string) => source.replace(/```\n$/u, '')],
    ['a kind it does not know', (source: string) => source.replace('kind: act', 'kind: shell')],
    ['a malformed key', (source: string) => source.replace(KEY, 'a')],
    ['a malformed alert', (source: string) => source.replace('checksum:', 'alerts: Payment failed\nchecksum:')],
    ['no body', (source: string) => source.replace(/await[\s\S]*;\n/u, '')],
  ])('is refused with %s', (_what, change) => {
    const changed = change(replaySource());
    expect(changed).not.toBe(replaySource());
    expect(parseReplay(changed).status).toBe('invalid');
  });
});
