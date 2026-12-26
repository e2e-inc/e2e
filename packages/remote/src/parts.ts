import { open, rm } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { partBytes } from './wire.ts';

/** How many transfers one lease may have unfinished at once. Each is a file, and at least one byte of the run's cap. */
const maxOpen = 64;
/** The highest part number plus one: 8 GiB of parts, which is all a run may send. */
const maxParts = 16_384;

interface Spool {
  /** One file for the whole body, written at each part's offset. */
  file: Promise<string>;
  got: Set<number>;
  /** The highest part number that arrived. */
  top: number;
  /** The one part shorter than the rest, which can only be the last. */
  short?: number;
  bytes: number;
  writes: Set<Promise<void>>;
}

/** A body that arrived in parts and is whole. */
export interface Assembled {
  id: string;
  bytes: number;
  read(): AsyncIterable<Buffer>;
}

/**
 * The bodies one lease is sending in parts, each in a file under the run's
 * private root. `charge` counts what is on disk against the run's cap and
 * throws past it, so a runner cannot leave more here than a run may send.
 */
export class Parts {
  private readonly spools = new Map<string, Spool>();
  /** Recent transfers that ended, so a part a proxy delivers late does not start one again. */
  private readonly ended = new Set<string>();

  constructor(
    private readonly root: Promise<string>,
    private readonly charge: (bytes: number) => void,
  ) {}

  /** Keep one part. A copy of a part that arrived changes nothing. */
  async write(id: string, index: number, bytes: Buffer) {
    if (!/^[\w-]{16,64}$/.test(id) || !Number.isSafeInteger(index) || index < 0 || index >= maxParts) {
      throw new Error('Invalid remote part');
    }
    if (bytes.length === 0 || bytes.length > partBytes) throw new Error('Invalid remote part');
    if (this.ended.has(id)) return;
    let spool = this.spools.get(id);
    if (!spool) {
      if (this.spools.size >= maxOpen) throw new Error('Too many unfinished remote transfers');
      const file = this.root.then((root) => join(root, 'parts-' + randomUUID()));
      file.catch(() => {});
      spool = { file, got: new Set(), top: -1, bytes: 0, writes: new Set() };
      this.spools.set(id, spool);
    }
    if (spool.got.has(index)) return;
    if (bytes.length < partBytes) {
      // Every part but the last is full, which bounds what the host remembers by what it stores.
      if (spool.short !== undefined) {
        await this.drop(id);
        throw new Error('Invalid remote part');
      }
      spool.short = index;
    }
    spool.got.add(index);
    spool.top = Math.max(spool.top, index);
    spool.bytes += bytes.length;
    const { file } = spool;
    const write = (async () => {
      this.charge(bytes.length);
      const handle = await open(await file, constants.O_RDWR | constants.O_CREAT, 0o600);
      try {
        await handle.write(bytes, 0, bytes.length, index * partBytes);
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

  /** The body named by a parts header, `id:count`, once every part of it is on disk. It stays until dropped. */
  async open(header: string): Promise<Assembled> {
    const [id = '', number] = header.split(':');
    const count = Number(number);
    const spool = this.spools.get(id);
    if (!spool) throw new Error('Unknown remote transfer');
    await Promise.allSettled(spool.writes);
    if (this.spools.get(id) !== spool) throw new Error('Unknown remote transfer');
    const last = count - 1;
    if (spool.got.size !== count || spool.top !== last || (spool.short !== undefined && spool.short !== last)) {
      await this.drop(id);
      throw new Error('Incomplete remote transfer');
    }
    const file = await spool.file;
    return { id, bytes: spool.bytes, read: () => createReadStream(file, { end: spool.bytes - 1 }) };
  }

  /** Remove a transfer's file. `refund` gives its bytes back to the run, unless they were moved to where they stay. */
  async drop(id: string, refund = true) {
    const spool = this.spools.get(id);
    this.ended.add(id);
    if (this.ended.size > 1024) this.ended.delete(this.ended.values().next().value!);
    if (!spool) return;
    this.spools.delete(id);
    if (refund) this.charge(-spool.bytes);
    await Promise.allSettled(spool.writes);
    await rm(await spool.file, { force: true }).catch(() => {});
  }

  /** Remove every unfinished transfer, as the lease is over. */
  async clear() {
    await Promise.all([...this.spools.keys()].map((id) => this.drop(id)));
  }
}
