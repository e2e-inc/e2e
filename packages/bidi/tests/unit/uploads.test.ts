import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSelectionFits, payloadsArgument, readUploads, selectionPaths, selectUploads } from '../../src/uploads.ts';

const root = path.resolve(import.meta.dirname, '../..');

describe('selectUploads', () => {
  it('resolves files against the project root', () => {
    const selection = selectUploads(root, ['package.json']);
    expect(selection).toEqual({ kind: 'files', files: [path.join(root, 'package.json')] });
    expect(selectionPaths(selection)).toEqual([path.join(root, 'package.json')]);
  });

  it('takes one directory alone', () => {
    expect(selectUploads(root, ['tests'])).toEqual({ kind: 'directory', directory: path.join(root, 'tests') });
  });

  it('refuses a directory beside files, and two directories', () => {
    expect(() => selectUploads(root, ['tests', 'package.json'])).toThrow(/File paths must be all files or a single directory/);
    expect(() => selectUploads(root, ['tests', 'src'])).toThrow(/Multiple directories are not supported/);
  });

  it('names a missing path the way Node reports it', () => {
    expect(() => selectUploads(root, ['missing file.txt'])).toThrow(`setInputFiles: ENOENT: no such file or directory, stat '${path.join(root, 'missing file.txt')}'`);
  });
});

describe('checkSelectionFits', () => {
  it('keeps directories for a webkitdirectory input, and files for any other', () => {
    const directory = selectUploads(root, ['tests']);
    const files = selectUploads(root, ['package.json']);
    expect(() => checkSelectionFits(directory, true)).not.toThrow();
    expect(() => checkSelectionFits(files, false)).not.toThrow();
    expect(() => checkSelectionFits(directory, false)).toThrow(/File input does not support directories, pass individual files instead/);
    expect(() => checkSelectionFits(files, true)).toThrow(/\[webkitdirectory\] input requires passing a path to a directory/);
  });
});

describe('payloadsArgument', () => {
  it('sends each file as its name, media type, and base64 bytes', () => {
    const bytes = new Uint8Array([9, 0, 128, 255, 7]).subarray(1, 4);
    expect(payloadsArgument([{ name: 'résumé.bin', mimeType: 'application/octet-stream', buffer: bytes }])).toEqual({
      type: 'array',
      value: [
        {
          type: 'object',
          value: [
            ['name', { type: 'string', value: 'résumé.bin' }],
            ['mimeType', { type: 'string', value: 'application/octet-stream' }],
            ['data', { type: 'string', value: Buffer.from([0, 128, 255]).toString('base64') }],
          ],
        },
      ],
    });
  });

  it('refuses a file with no name', () => {
    expect(() => payloadsArgument([{ name: '', mimeType: 'text/plain', buffer: new Uint8Array() }])).toThrow(/nonempty name/);
  });
});

describe('readUploads', () => {
  it('reads each file as its base name, its media type by extension, and its bytes', () => {
    const [manifest, table] = readUploads(selectUploads(root, ['package.json', 'tests/unit/uploads.test.ts']));
    expect(manifest).toEqual({ name: 'package.json', mimeType: 'application/json', buffer: readFileSync(path.join(root, 'package.json')) });
    expect(table).toMatchObject({ name: 'uploads.test.ts', mimeType: 'application/octet-stream' });
  });

  it('refuses a directory as unsupported', () => {
    expect(() => readUploads(selectUploads(root, ['tests']))).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/cannot read a directory on the runner/) }));
  });

  it('refuses files over 50 MB in all before reading them', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-uploads-'));
    try {
      for (const name of ['a.bin', 'b.bin']) {
        writeFileSync(path.join(dir, name), '');
        truncateSync(path.join(dir, name), 26 * 1024 * 1024);
      }
      expect(() => readUploads(selectUploads(dir, ['a.bin', 'b.bin']))).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/the files total 52\.0 MB; .* at most 50 MB/) }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
