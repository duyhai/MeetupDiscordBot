import { deflateSync } from 'node:zlib';

// Small files built byte by byte that make a careless decoder use far more
// memory or time than their size suggests. Nothing here is a real picture.

/** Any CRC will do for a chunk that is dropped unread; these are right anyway. */
function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** `png` with chunks put in just after its header. */
export function withPngChunks(png: Buffer, chunks: readonly Buffer[]): Buffer {
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
}

/** Text chunks that unpack to `count` times `size` bytes. */
export function textBombs(
  type: 'zTXt' | 'iTXt',
  count: number,
  size: number,
): Buffer[] {
  const packed = deflateSync(Buffer.alloc(size, 97), { level: 9 });
  return Array.from({ length: count }, (_, i) =>
    pngChunk(
      type,
      Buffer.concat([
        Buffer.from(`k${i}\0`, 'latin1'),
        // zTXt: method. iTXt: packed, method, no language, no translation.
        Buffer.from(type === 'zTXt' ? [0] : [1, 0, 0, 0]),
        packed,
      ]),
    ),
  );
}

/** EXIF whose `entries` entries all point at the same `size` bytes. */
export function exifBomb(entries: number, size: number): Buffer {
  const head = Buffer.alloc(10 + entries * 12 + 4);
  head.write('II*\0', 0, 'latin1');
  head.writeUInt32LE(8, 4);
  head.writeUInt16LE(entries, 8);
  for (let i = 0; i < entries; i += 1) {
    const at = 10 + i * 12;
    head.writeUInt16LE(0x9286, at);
    head.writeUInt16LE(7, at + 2);
    head.writeUInt32LE(size, at + 4);
    head.writeUInt32LE(8, at + 8);
  }
  return Buffer.concat([
    head,
    Buffer.alloc(Math.max(0, size - head.length + 8), 97),
  ]);
}

const riffChunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};

export function webpOf(chunks: readonly Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** The VP8X header chunk: flags 0x08 EXIF, 0x10 alpha. */
export function vp8x(flags: number, width: number, height: number): Buffer {
  const data = Buffer.alloc(10);
  data[0] = flags;
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riffChunk('VP8X', data);
}

export { riffChunk };

/**
 * A lossless WebP body with one set of code tables for every 4x4 block,
 * `across` x `down` of them: 4.5 bytes of file for about 5 KB of tables.
 */
export function manyTables(
  across: number,
  down: number,
  header = true,
): { data: Buffer; width: number; height: number } {
  const out: number[] = [];
  let bit = 0;
  const put = (value: number, bits: number): void => {
    for (let i = 0; i < bits; i += 1) {
      if (bit % 8 === 0) out.push(0);
      out[bit >> 3] |= ((value >> i) & 1) << (bit & 7);
      bit += 1;
    }
  };
  const width = across * 4;
  const height = down * 4;
  if (header) {
    put(0x2f, 8);
    put(width - 1, 14);
    put(height - 1, 14);
    put(0, 4);
  }
  /** One symbol, 0, that takes no bits to write. */
  const onlyZero = (): void => put(0b0001, 4);
  /** 256 symbols of 8 bits each, then `rest` unused ones. */
  const eightBits = (rest: number): void => {
    put(0, 1);
    put(8, 4);
    for (let i = 0; i < 12; i += 1) put(i === 1 || i === 11 ? 1 : 0, 3);
    put(0, 1);
    for (let i = 0; i < 256; i += 1) put(0, 1);
    if (rest > 0) {
      put(1, 1);
      put(rest - 11, 7);
    }
  };
  const reversed = (v: number): number => {
    let r = 0;
    for (let i = 0; i < 8; i += 1) r |= ((v >> i) & 1) << (7 - i);
    return r;
  };
  put(0, 1); // no transform
  put(0, 1); // no colour cache
  put(1, 1); // more than one set of tables
  put(0, 3); // one per 4x4 block
  put(0, 1); // the map of them: no colour cache
  eightBits(24);
  eightBits(0);
  onlyZero();
  onlyZero();
  onlyZero();
  const sets = across * down;
  for (let i = 0; i < sets; i += 1) {
    put(reversed(i & 255), 8);
    put(reversed(i >> 8), 8);
  }
  for (let i = 0; i < sets * 5; i += 1) onlyZero();
  return { data: Buffer.from(out), width, height };
}

const jpegSegment = (marker: number, data: readonly number[]): Buffer =>
  Buffer.from([
    0xff,
    marker,
    (data.length + 2) >> 8,
    (data.length + 2) & 255,
    ...data,
  ]);

/**
 * A legal 8x8 JPEG in 2,649 different scans: every bit of every value of
 * each colour in a scan of its own, all of them zero.
 */
export function manyScans(): Buffer {
  const zeroCode = (table: number): Buffer =>
    jpegSegment(0xc4, [table, 1, ...Array<number>(15).fill(0), 0]);
  const parts = [
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xdb, [0, ...Array<number>(64).fill(1)]),
    jpegSegment(0xc2, [8, 0, 8, 0, 8, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
    zeroCode(0x00),
    zeroCode(0x10),
  ];
  const scan = (part: number, from: number, high: number, low: number) =>
    parts.push(
      jpegSegment(0xda, [1, part, 0, from, from, (high << 4) | low]),
      Buffer.from([0x7f]),
    );
  for (let part = 1; part <= 3; part += 1) {
    scan(part, 0, 0, 0);
    for (let k = 1; k < 64; k += 1) {
      scan(part, k, 0, 13);
      for (let low = 12; low >= 0; low -= 1) {
        scan(part, k, low + 1, low);
      }
    }
  }
  return Buffer.concat([...parts, Buffer.from([0xff, 0xd9])]);
}
