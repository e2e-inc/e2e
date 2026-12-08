import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSelectionFits, payloadsArgument, selectionPaths, selectUploads } from '../../src/uploads.ts';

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
