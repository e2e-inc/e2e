import { randomBytes } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';

export interface AtomicWriteOptions {
  readonly mode?: number;
}

function temporaryPath(filePath: string): string {
  return `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
}

export async function placeFile<T>(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions,
  place: (temporary: string) => Promise<T>,
): Promise<T> {
  const temporary = temporaryPath(filePath);
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: options.mode });
    return await place(temporary);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await placeFile(filePath, content, options, (temporary) => rename(temporary, filePath));
}

export function writeFileAtomicSync(filePath: string, content: string, options: AtomicWriteOptions = {}): void {
  const temporary = temporaryPath(filePath);
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: options.mode });
    renameSync(temporary, filePath);
  } catch (cause) {
    try {
      unlinkSync(temporary);
    } catch {
    }
    throw cause;
  }
}
