import { decodeSync, encodeSync } from '@swc/anyformat-image';
/** An 8-bit RGBA image, rows top to bottom. */
export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}
/**
 * Decodes PNG bytes to 8-bit RGBA, whatever the color type, bit depth, or
 * palette; throws on bytes that are not a PNG. The pixels are the ones the
 * file stores, an EXIF orientation ignored.
 */
export function decodeRgba(bytes: Uint8Array): Rgba {
  const { width, height, data } = decodeSync(bytes, { formats: ['png'], orientation: 'ignore' });
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}
/** Encodes an image as PNG bytes, each row adaptively filtered. */
export function encodeRgba(image: Rgba): Uint8Array {
  const png = encodeSync(image, { format: 'png', filter: 'adaptive' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
