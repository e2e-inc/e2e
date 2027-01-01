import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prettyJsonChunks, writeJsonReport } from '../../src/report/write.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-write-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeJsonReport', () => {
  it('creates missing parent directories', async () => {
    const file = path.join(dir, 'deep', 'nested', 'report.json');
    await writeJsonReport(file, []);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('atomically replaces an existing report', async () => {
    const file = path.join(dir, 'report.json');
    await writeJsonReport(file, { version: 1 });
    await writeJsonReport(file, { version: 2 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2 });
    expect(readdirSync(dir)).toEqual(['report.json']);
  });

  it('matches JSON.stringify(doc, null, 2) byte-for-byte across edge values and multi-chunk output', async () => {
    const doc = {
      schemaVersion: 'report-1',
      emptyObj: {},
      emptyArr: [],
      omittedObj: { a: undefined, b: () => 1, c: Symbol('x') },
      arrEdge: [undefined, () => 1, Symbol('x'), Number.NaN, Number.POSITIVE_INFINITY, null, true, false, 'line1\nline2 …'],
      date: new Date('2027-01-01T00:00:00.000Z'),
      customToJson: { toJSON: () => ({ ok: true }) },
      omittedToJson: { toJSON: () => undefined },
      boxed: [new Number(42), new String('hi'), new Boolean(false)],
      run: {
        id: 'run-1',
        results: Array.from({ length: 600 }, (_, i) => ({
          id: `r-${i}`,
          title: `case ${i} …`,
          nested: { items: [i, { label: `a\nb\tc ${i}` }] },
        })),
      },
    };
    const expected = `${JSON.stringify(doc, null, 2)}\n`;
    const chunks = [...prettyJsonChunks(doc)];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(expected);

    const file = path.join(dir, 'parity.json');
    await writeJsonReport(file, doc);
    expect(readFileSync(file, 'utf8')).toBe(expected);
  });

  it('cleans up its temp file when serialization throws on a circular reference', async () => {
    const file = path.join(dir, 'circular.json');
    const cycle: Record<string, unknown> = { a: 1 };
    cycle['self'] = cycle;
    await expect(writeJsonReport(file, cycle)).rejects.toThrow(TypeError);
    expect(readdirSync(dir)).toEqual([]);
  });
});
