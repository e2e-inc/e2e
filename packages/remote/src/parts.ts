import { open, rm } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { blobBytes, partBytes, requestBytes } from './wire.ts';

const maxOpen = 64;
const maxParts = 16_384;
const maxMemoryTransferBytes = requestBytes + blobBytes;
const maxMemoryTotalBytes = 256 * 1024 * 1024;

interface Spool {
  readonly memory: boolean;
  file?: Promise<string>;
  chunks?: Map<number, Buffer>;
  got: Set<number>;
  top: number;
  short?: number;
  bytes: number;
  writes: Set<Promise<void>>;
}

export interface Assembled {
  id: string;
  bytes: number;
  read(): AsyncIterable<Buffer>;
}

export class Parts {
  private readonly spools = new Map<string, Spool>();
  private readonly ended = new Set<string>();
  private memoryBytes = 0;

  constructor(
    private readonly root: Promise<string>,
    private readonly charge: (bytes: number) => void,
  ) {}

  async write(id: string, index: number, bytes: Buffer, memory = false) {
    if (!/^[\w-]{16,64}$/.test(id) || !Number.isSafeInteger(index) || index < 0 || index >= maxParts) {
      throw new Error('Invalid remote part');
    }
    if (bytes.length === 0 || bytes.length > partBytes) throw new Error('Invalid remote part');
    if (this.ended.has(id)) return;
    let spool = this.spools.get(id);
    if (!spool) {
      if (this.spools.size >= maxOpen) throw new Error('Too many unfinished remote transfers');
      if (memory) {
        spool = { memory: true, chunks: new Map(), got: new Set(), top: -1, bytes: 0, writes: new Set() };
      } else {
        const file = this.root.then((root) => join(root, 'parts-' + randomUUID()));
        file.catch(() => {});
        spool = { memory: false, file, got: new Set(), top: -1, bytes: 0, writes: new Set() };
      }
      this.spools.set(id, spool);
    }
    if (spool.memory !== memory) {
      await this.drop(id);
      throw new Error('Invalid remote part');
    }
    if (spool.got.has(index)) return;
    if (bytes.length < partBytes) {
      if (spool.short !== undefined) {
        await this.drop(id);
        throw new Error('Invalid remote part');
      }
      spool.short = index;
    }
    if (memory) {
      if (spool.bytes + bytes.length > maxMemoryTransferBytes) {
        await this.drop(id);
        throw new Error('Remote request exceeds 16 MiB');
      }
      if (this.memoryBytes + bytes.length > maxMemoryTotalBytes) {
        await this.drop(id);
        throw new Error('Too many unfinished remote transfers');
      }
      try {
        this.charge(bytes.length);
      } catch (error) {
        await this.drop(id);
        throw error;
      }
      spool.got.add(index);
      spool.top = Math.max(spool.top, index);
      spool.bytes += bytes.length;
      this.memoryBytes += bytes.length;
      spool.chunks!.set(index, bytes);
      return;
    }
    spool.got.add(index);
    spool.top = Math.max(spool.top, index);
    spool.bytes += bytes.length;
    const file = spool.file!;
    const write = (async () => {
      this.charge(bytes.length);
      const handle = await open(await file, constants.O_RDWR | constants.O_CREAT, 0o600);
      try {
        for (let done = 0; done < bytes.length; ) {
          const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, index * partBytes + done);
          if (bytesWritten === 0) throw new Error('Remote part could not be stored');
          done += bytesWritten;
        }
      } finally {
        await handle.close();
      }
    })();
    spool.writes.add(write);
    try {
      await write;
    } catch (error) {
      await this.drop(id);
      throw error;
    } finally {
      spool.writes.delete(write);
    }
  }

  async open(header: string, expectMemory = false): Promise<Assembled> {
    const [id = '', number] = header.split(':');
    const count = Number(number);
    const spool = this.spools.get(id);
    if (!spool) throw new Error('Unknown remote transfer');
    await Promise.allSettled(spool.writes);
    if (this.spools.get(id) !== spool) throw new Error('Unknown remote transfer');
    if (spool.memory !== expectMemory) {
      await this.drop(id);
      throw new Error('Invalid remote transfer');
    }
    const last = count - 1;
    if (spool.got.size !== count || spool.top !== last || (spool.short !== undefined && spool.short !== last)) {
      await this.drop(id);
      throw new Error('Incomplete remote transfer');
    }
    if (spool.memory) {
      const ordered = Array.from({ length: count }, (_, index) => spool.chunks!.get(index)!);
      return {
        id,
        bytes: spool.bytes,
        read: async function* () {
          for (const chunk of ordered) yield chunk;
        },
      };
    }
    const file = await spool.file!;
    return { id, bytes: spool.bytes, read: () => createReadStream(file, { end: spool.bytes - 1 }) };
  }

  async drop(id: string, refund = true) {
    const spool = this.spools.get(id);
    this.ended.add(id);
    if (this.ended.size > 1024) this.ended.delete(this.ended.values().next().value!);
    if (!spool) return;
    this.spools.delete(id);
    if (refund) this.charge(-spool.bytes);
    if (spool.memory) {
      this.memoryBytes -= spool.bytes;
      for (const chunk of spool.chunks!.values()) chunk.fill(0);
      spool.chunks!.clear();
      return;
    }
    await Promise.allSettled(spool.writes);
    await rm(await spool.file!, { force: true }).catch(() => {});
  }

  async clear() {
    await Promise.all([...this.spools.keys()].map((id) => this.drop(id)));
  }
}
