import { describe, expect, it } from 'vitest';
import { mediaTypeOf } from '../../src/media-types.ts';

describe('mediaTypeOf', () => {
  it('reads the media type of a web file from its extension, as @e2e-dev/web serves it', () => {
    expect(mediaTypeOf('captions.vtt')).toBe('text/vtt');
    expect(mediaTypeOf('assets/clip.MP4')).toBe('video/mp4');
    expect(mediaTypeOf('song.mp3')).toBe('audio/mpeg');
    expect(mediaTypeOf('photo.avif')).toBe('image/avif');
    expect(mediaTypeOf('font.ttf')).toBe('font/ttf');
    expect(mediaTypeOf('site.webmanifest')).toBe('application/manifest+json');
    expect(mediaTypeOf('/srv/index.html')).toBe('text/html');
  });

  it('falls back to application/octet-stream for an extension it does not know, or none', () => {
    expect(mediaTypeOf('data.bin')).toBe('application/octet-stream');
    expect(mediaTypeOf('archive.unknown')).toBe('application/octet-stream');
    expect(mediaTypeOf('README')).toBe('application/octet-stream');
  });
});
