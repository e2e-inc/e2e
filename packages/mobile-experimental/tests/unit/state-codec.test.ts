import { gzipSync } from 'node:zlib';
import { create, WriteEntry } from 'tar';
import { describe, expect, it } from 'vitest';
import { assertRawTar, MOBILE_STATE_FORMAT, MOBILE_STATE_VERSION, unpackMobileStateBlob } from '../../src/state/codec.ts';

async function packTar(entries: readonly WriteEntry[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of create({ portable: true }, [...entries])) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('state codec tar completeness', () => {
  it('rejects outer and inner tar archives truncated mid-header or missing the 1024-byte EOF trailer', async () => {
    const manifest = Buffer.from(JSON.stringify({ format: MOBILE_STATE_FORMAT, version: MOBILE_STATE_VERSION, platform: 'android', appId: 'com.example.app' }));
    const innerTar = await packTar([
      new WriteEntry({ path: 'files/', type: 'Directory', mode: 0o700 }),
      new WriteEntry({ path: 'files/a.txt', type: 'File', mode: 0o600 }, Buffer.from('hello')),
    ]);
    const outerTar = await packTar([
      new WriteEntry({ path: 'manifest.json', type: 'File', mode: 0o600 }, manifest),
      new WriteEntry({ path: 'data.tar', type: 'File', mode: 0o600 }, innerTar),
    ]);

    expect(() => assertRawTar(Buffer.alloc(0))).not.toThrow();
    expect(() => assertRawTar(innerTar)).not.toThrow();
    expect(() => assertRawTar(innerTar.subarray(0, 700))).toThrow(/session state archive is invalid/);
    expect(() => assertRawTar(innerTar.subarray(0, innerTar.length - 1024))).toThrow(/session state archive is invalid/);
    expect(() => assertRawTar(innerTar.subarray(0, innerTar.length - 512))).toThrow(/session state archive is invalid/);

    const gzBlob = (tar: Buffer) => ({ data: new Blob([new Uint8Array(gzipSync(tar))], { type: 'application/gzip' }) });
    await expect(unpackMobileStateBlob(gzBlob(outerTar))).resolves.toMatchObject({ files: expect.any(Map) });
    await expect(unpackMobileStateBlob(gzBlob(outerTar.subarray(0, 1224)))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(unpackMobileStateBlob(gzBlob(outerTar.subarray(0, outerTar.length - 1024)))).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});
