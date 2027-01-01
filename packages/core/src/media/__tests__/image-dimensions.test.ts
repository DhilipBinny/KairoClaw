import { describe, it, expect } from 'vitest';
import zlib from 'node:zlib';
import { imageDimensions } from '../image-dimensions.js';

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
}

function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webp(chunk: string, body: number[]): Buffer {
  const head = Buffer.alloc(20);
  head.write('RIFF', 0, 'ascii');
  head.write('WEBP', 8, 'ascii');
  head.write(chunk, 12, 'ascii');
  return Buffer.concat([head, Buffer.from(body), Buffer.alloc(16)]);
}

describe('imageDimensions', () => {
  it('reads a PNG', () => {
    expect(imageDimensions(png(1024, 1536))).toEqual({ width: 1024, height: 1536 });
  });

  it('reads a JPEG whose size comes after other segments', () => {
    expect(imageDimensions(jpeg(2560, 1440))).toEqual({ width: 2560, height: 1440 });
  });

  it('reads a GIF', () => {
    expect(imageDimensions(Buffer.from([...Buffer.from('GIF89a'), 0x20, 0x03, 0x58, 0x02, 0, 0, 0]))).toEqual({ width: 800, height: 600 });
  });

  it('reads an extended WebP', () => {
    const buf = webp('VP8X', [0, 0, 0, 0, 0xff, 0x0f, 0x00, 0x6f, 0x17, 0x00]);

    expect(imageDimensions(buf)).toEqual({ width: 4096, height: 6000 });
  });

  it('reads a lossy WebP', () => {
    const buf = webp('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]);

    expect(imageDimensions(buf)).toEqual({ width: 640, height: 480 });
  });

  it('reads a lossless WebP', () => {
    const bits = (100 - 1) | ((50 - 1) << 14);
    const buf = webp('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff]);

    expect(imageDimensions(buf)).toEqual({ width: 100, height: 50 });
  });

  it('rejects a RIFF file that is not a WebP image', () => {
    const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(30)]);

    expect(imageDimensions(wav)).toBeNull();
  });

  it('rejects a truncated JPEG with no size segment', () => {
    expect(imageDimensions(jpeg(10, 10).subarray(0, 12))).toBeNull();
  });

  it('rejects data that is not an image', () => {
    expect(imageDimensions(Buffer.from('%PDF-1.7 not an image at all'))).toBeNull();
  });

  it('reads a complete, decodable PNG', () => {
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(zlib.crc32(body), body.length + 4);
      return out;
    };
    const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const pixels = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 0, 0, 255]));
    const file = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);

    expect(imageDimensions(file)).toEqual({ width: 2, height: 1 });
  });

  it('rejects a PNG with zero width', () => {
    expect(imageDimensions(png(0, 10))).toBeNull();
  });

  it('rejects a PNG whose header chunk has the wrong length', () => {
    const buf = png(10, 10);
    buf.writeUInt32BE(12, 8);

    expect(imageDimensions(buf)).toBeNull();
  });

  it('rejects a JPEG frame header too short to hold a size', () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08, 0x01, 0x00, 0x01, 0x00, 0x00]);

    expect(imageDimensions(buf)).toBeNull();
  });

  it('rejects a JPEG segment that runs past the end of the data', () => {
    const buf = Buffer.concat([jpeg(10, 10).subarray(0, 4), Buffer.from([0xff, 0xff]), Buffer.alloc(8)]);

    expect(imageDimensions(buf)).toBeNull();
  });

  it('rejects a GIF with only the signature and size', () => {
    expect(imageDimensions(Buffer.from([...Buffer.from('GIF89a'), 0x20, 0x03, 0x58, 0x02]))).toBeNull();
  });

  it('rejects a lossy WebP without a frame start code', () => {
    expect(imageDimensions(webp('VP8 ', [0, 0, 0, 0, 0, 0, 0x80, 0x02, 0xe0, 0x01]))).toBeNull();
  });
});
