/**
 * What `setInputFiles` hands a file input: files on disk, one directory for a
 * `webkitdirectory` input, or files held in memory. Paths are checked here
 * with the words the web engine's (Playwright's) refusals use, so a test
 * that asserts on them reads the same on both engines. In-memory files never
 * touch the disk: the page builds them from their bytes, as Playwright's own
 * page-side `setInputFiles` does, which keeps each file's name and media type
 * exactly as given.
 */

import { readFileSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';
import { TestError } from '@e2e-dev/core/engine';
import { unsupported } from './errors.ts';
import { mediaTypeOf } from './media-types.ts';
import { PRISTINE } from './page-lib.ts';

/** What a list of upload paths names: regular files, or exactly one directory. */
export type UploadSelection = { readonly kind: 'files'; readonly files: readonly string[] } | { readonly kind: 'directory'; readonly directory: string };

/** One in-memory file, as the `setInputFilePayloads` action carries it. */
export interface UploadPayload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Uint8Array;
}

/** `setInputFiles` refused its argument: the test's to fix. */
function refused(reason: string, cause?: unknown): TestError {
  return new TestError('INVALID_ARGUMENT', `setInputFiles: ${reason}`, cause === undefined ? undefined : { cause });
}

/**
 * Resolves `paths` against the project root and checks what each names:
 * every one a regular file, or a single directory. A missing path is
 * reported as Node's `stat` reports it (`ENOENT: no such file or
 * directory, stat '<path>'`), as the web engine does.
 */
export function selectUploads(projectRoot: string, paths: readonly string[]): UploadSelection {
  const resolved = paths.map((file) => path.resolve(projectRoot, file));
  const directories: string[] = [];
  for (const file of resolved) {
    const stat = statOf(file);
    if (stat.isDirectory()) directories.push(file);
    else if (!stat.isFile()) throw refused(`${file} is not a regular file; pass the files themselves`);
  }
  if (directories.length > 1) throw refused('Multiple directories are not supported');
  if (directories.length === 1 && resolved.length > 1) throw refused('File paths must be all files or a single directory');
  return directories.length === 1 ? { kind: 'directory', directory: directories[0]! } : { kind: 'files', files: resolved };
}

/** What is at a path to upload. A path the file system refuses to read is the test's argument to fix, as a missing one is. */
function statOf(file: string): Stats {
  try {
    return statSync(file);
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
    if (code === 'ENOENT') throw refused(`ENOENT: no such file or directory, stat '${file}'`, cause);
    throw refused(`cannot read ${file}${code === undefined ? '' : ` (${code})`}`, cause);
  }
}

/**
 * Checks a selection against the input it goes to: a `webkitdirectory`
 * input takes one directory, any other input takes files only.
 */
export function checkSelectionFits(selection: UploadSelection, takesDirectory: boolean): void {
  if (selection.kind === 'directory' && !takesDirectory) throw refused('File input does not support directories, pass individual files instead');
  if (selection.kind === 'files' && selection.files.length > 0 && takesDirectory) throw refused('[webkitdirectory] input requires passing a path to a directory');
}

/** The paths `input.setFiles` takes for a selection: the directory itself, which the browser walks, or the files. */
export function selectionPaths(selection: UploadSelection): string[] {
  return selection.kind === 'directory' ? [selection.directory] : [...selection.files];
}

/** The most bytes one `setInputFiles` reads into memory for a browser on another machine, Playwright's limit. */
const REMOTE_UPLOAD_LIMIT = 50 * 1024 * 1024;

/**
 * The files of a selection as in-memory payloads, for a browser that cannot
 * read the runner's disk (a hosted one, or `connect`): each named by its
 * base name, with the media type its extension implies. A directory cannot
 * go that way, and the files may total at most 50 MB.
 */
export function readUploads(selection: UploadSelection): UploadPayload[] {
  if (selection.kind === 'directory') {
    throw unsupported('setInputFiles: a browser on another machine (a hosted browser, or connect) cannot read a directory on the runner; pass the files themselves');
  }
  const bytes = selection.files.reduce((total, file) => total + statOf(file).size, 0);
  if (bytes > REMOTE_UPLOAD_LIMIT) {
    throw refused(`the files total ${(bytes / 1024 / 1024).toFixed(1)} MB; a browser on another machine (a hosted browser, or connect) takes at most 50 MB in one call`);
  }
  return selection.files.map((file) => ({ name: path.basename(file), mimeType: mediaTypeOf(file), buffer: readFileSync(file) }));
}

/** A page function: whether the element (the call's argument) is a file input that takes a directory. */
export const TAKES_DIRECTORY = `(element) => {
  const { HTMLInputElement } = ${PRISTINE};
  return element instanceof HTMLInputElement && element.webkitdirectory === true;
}`;

/**
 * A page function that builds `files` (name, media type, base64 bytes) as
 * `File`s, sets them on the file input passed first, and fires `input`
 * (composed, so it crosses a shadow root) and `change`, as a user's choice
 * does. Answers why it refused, or nothing once the files are set. A
 * `webkitdirectory` input takes a directory, so it refuses files, with the
 * words of the web engine's (Playwright's) refusal.
 */
export const SET_PAYLOADS = `(input, files) => {
  const { DataTransfer, Event, File, HTMLInputElement, Uint8Array, atob } = ${PRISTINE};
  if (!(input instanceof HTMLInputElement) || input.type !== 'file') return 'the element is not a file input';
  if (files.length > 0 && input.webkitdirectory) return '[webkitdirectory] input requires passing a path to a directory';
  if (files.length > 1 && !input.multiple) return 'the file input takes one file, not ' + files.length + ': it has no multiple attribute';
  const transfer = new DataTransfer();
  for (const file of files) {
    const text = atob(file.data);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    transfer.items.add(new File([bytes], file.name, { type: file.mimeType }));
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return undefined;
}`;

/** The payloads as the `SET_PAYLOADS` call's argument: a BiDi list of `{ name, mimeType, data }` objects, the bytes in base64. */
export function payloadsArgument(files: readonly UploadPayload[]): { type: 'array'; value: { type: 'object'; value: [string, { type: 'string'; value: string }][] }[] } {
  for (const file of files) {
    if (typeof file.name !== 'string' || file.name === '') throw refused('every in-memory file needs a nonempty name');
  }
  return {
    type: 'array',
    value: files.map((file) => ({
      type: 'object',
      value: [
        ['name', { type: 'string', value: file.name }],
        ['mimeType', { type: 'string', value: file.mimeType }],
        ['data', { type: 'string', value: Buffer.from(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength).toString('base64') }],
      ],
    })),
  };
}
