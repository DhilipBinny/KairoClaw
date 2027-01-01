import { describe, it, expect } from 'vitest';
import { sniffBase64Mime, detectBase64Image } from '../media-utils.js';

/** A RIFF header with the given format FourCC, followed by some payload bytes. */
function riff(format: string): string {
  const header = Buffer.alloc(32);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(24, 4);
  header.write(format, 8, 'latin1');
  return header.toString('base64');
}

describe('sniffBase64Mime', () => {
  it('recognises a RIFF container with the WEBP FourCC as WebP', () => {
    expect(sniffBase64Mime(riff('WEBP'))).toEqual({ ext: 'webp', mime: 'image/webp' });
  });

  it('rejects a WAV file even though it starts with RIFF', () => {
    expect(sniffBase64Mime(riff('WAVE'))).toBeNull();
  });

  it('rejects an AVI file even though it starts with RIFF', () => {
    expect(sniffBase64Mime(riff('AVI '))).toBeNull();
  });

  it('rejects a RIFF header too short to hold a format FourCC', () => {
    const truncated = Buffer.from('RIFF\x18\x00', 'latin1').toString('base64');

    expect(sniffBase64Mime(truncated)).toBeNull();
  });

  it('rejects malformed base64 that happens to start with the RIFF prefix', () => {
    expect(sniffBase64Mime('UklG!!!!not-base64')).toBeNull();
  });

  it('still recognises PNG, JPEG and GIF by their prefixes', () => {
    const png = Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1').toString('base64');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString('base64');
    const gif = Buffer.from('GIF89a000000', 'latin1').toString('base64');

    expect([sniffBase64Mime(png)?.mime, sniffBase64Mime(jpeg)?.mime, sniffBase64Mime(gif)?.mime])
      .toEqual(['image/png', 'image/jpeg', 'image/gif']);
  });

  it('returns null for empty input', () => {
    expect(sniffBase64Mime('')).toBeNull();
  });
});

describe('detectBase64Image', () => {
  it('does not flag a long base64 WAV blob as an image', () => {
    const wav = riff('WAVE') + 'A'.repeat(2000);

    expect(detectBase64Image(wav)).toBeNull();
  });

  it('flags a long base64 WebP blob behind a data URI', () => {
    const webp = `data:image/webp;base64,${riff('WEBP')}${'A'.repeat(2000)}`;

    expect(detectBase64Image(webp)?.mime).toBe('image/webp');
  });
});
