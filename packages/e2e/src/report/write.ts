import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '@e2e-dev/core/lib/internal/atomic-write';

const STREAM_DEPTH_LIMIT = 3;
const CHUNK_TARGET_CHARS = 65_536;

function resolveToJson(value: unknown, key: string): unknown {
  if (typeof value === 'object' && value !== null && 'toJSON' in value) {
    const fn = (value as { toJSON?: unknown }).toJSON;
    if (typeof fn === 'function') return (fn as (k: string) => unknown).call(value, key);
  }
  return value;
}

function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function indentMultiline(text: string, indent: string): string {
  return indent === '' ? text : text.replaceAll('\n', `\n${indent}`);
}

const BOXED_TAGS = new Set(['[object Number]', '[object String]', '[object Boolean]']);

function isBoxedPrimitive(value: object): boolean {
  return BOXED_TAGS.has(Object.prototype.toString.call(value));
}

function* emitPretty(value: unknown, depth: number, seen: Set<object>): Generator<string> {
  if (value === null || typeof value !== 'object' || isBoxedPrimitive(value)) {
    yield JSON.stringify(value) ?? 'null';
    return;
  }
  if (seen.has(value)) throw new TypeError('Converting circular structure to JSON');
  if (depth >= STREAM_DEPTH_LIMIT) {
    const serialized = JSON.stringify(value, null, 2);
    yield serialized === undefined ? 'null' : indentMultiline(serialized, '  '.repeat(depth));
    return;
  }

  seen.add(value);
  try {
    const indent = '  '.repeat(depth);
    const childIndent = '  '.repeat(depth + 1);
    if (Array.isArray(value)) {
      if (value.length === 0) {
        yield '[]';
        return;
      }
      yield '[\n';
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) yield ',\n';
        yield childIndent;
        const item = resolveToJson(value[i], String(i));
        if (isOmitted(item)) yield 'null';
        else yield* emitPretty(item, depth + 1, seen);
      }
      yield `\n${indent}]`;
      return;
    }

    const entries: [string, unknown][] = [];
    for (const [key, raw] of Object.entries(value)) {
      const resolved = resolveToJson(raw, key);
      if (!isOmitted(resolved)) entries.push([key, resolved]);
    }
    if (entries.length === 0) {
      yield '{}';
      return;
    }
    yield '{\n';
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (i > 0) yield ',\n';
      yield `${childIndent}${JSON.stringify(entry[0])}: `;
      yield* emitPretty(entry[1], depth + 1, seen);
    }
    yield `\n${indent}}`;
  } finally {
    seen.delete(value);
  }
}

export function* prettyJsonChunks(document: unknown): Generator<string> {
  const root = resolveToJson(document, '');
  if (root === null || typeof root !== 'object') {
    yield `${JSON.stringify(root, null, 2)}\n`;
    return;
  }
  let buffer = '';
  for (const part of emitPretty(root, 0, new Set())) {
    if (buffer.length + part.length >= CHUNK_TARGET_CHARS && buffer.length > 0) {
      yield buffer;
      buffer = part;
    } else {
      buffer += part;
    }
    if (buffer.length >= CHUNK_TARGET_CHARS) {
      yield buffer;
      buffer = '';
    }
  }
  yield `${buffer}\n`;
}

async function writeAll(handle: FileHandle, text: string): Promise<void> {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    offset += bytesWritten;
  }
}

export async function writeTextReport(filePath: string, content: string): Promise<void> {
  mkdirSync(path.dirname(filePath), { recursive: true });
  await writeFileAtomic(filePath, content);
}

export async function writeJsonReport(filePath: string, document: unknown): Promise<void> {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, 'w');
    for (const chunk of prettyJsonChunks(document)) {
      await writeAll(handle, chunk);
    }
    await handle.close();
    handle = undefined;
    await rename(temporary, filePath);
  } catch (cause) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw cause;
  }
}

export function toPosixPath(relative: string): string {
  return relative.split(path.sep).join(path.posix.sep);
}

export function posixRelative(from: string, to: string): string {
  return toPosixPath(path.relative(from, to)) || '.';
}
