import { stripImageMetadata, ThumbType } from '../../helpers/imageBytes.js';

/**
 * A WebP's lossless parts (a whole picture, or its see-through layer) may
 * hold a set of code tables for every few pixels: about 4.5 bytes of file
 * for 5 KB of memory. This keeps that near 60 MB.
 */
export const LOSSLESS_WEBP_MAX_BYTES = 50 * 1024;

/** An embedded size or offset is never trusted: reads past the end are undefined. */
function rotationIn(exif: Buffer): number | undefined {
  const tiff =
    exif.toString('latin1', 0, 6) === 'Exif\0\0' ? exif.subarray(6) : exif;
  const order = tiff.toString('latin1', 0, 4);
  if (tiff.length < 8 || (order !== 'II*\0' && order !== 'MM\0*')) {
    return undefined;
  }
  const little = order === 'II*\0';
  const u16 = (at: number): number => {
    if (little) {
      return tiff.readUInt16LE(at);
    }
    return tiff.readUInt16BE(at);
  };
  const start = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  if (start + 2 > tiff.length) {
    return undefined;
  }
  const entries = u16(start);
  for (let i = 0; i < entries; i += 1) {
    const at = start + 2 + i * 12;
    if (at + 12 > tiff.length) {
      return undefined;
    }
    // Orientation, one SHORT.
    if (u16(at) === 0x0112 && u16(at + 2) === 3) {
      return u16(at + 8);
    }
  }
  return undefined;
}

interface Part {
  type: string;
  data: Buffer;
  /** The part with its own header, as it is in the file. */
  whole: Buffer;
}

function pngParts(b: Buffer): Part[] {
  const parts: Part[] = [];
  let p = 8;
  while (p + 12 <= b.length) {
    const end = p + 12 + b.readUInt32BE(p);
    parts.push({
      type: b.toString('latin1', p + 4, p + 8),
      data: b.subarray(p + 8, end - 4),
      whole: b.subarray(p, end),
    });
    p = end;
  }
  return parts;
}

function webpParts(b: Buffer, from = 12): Part[] {
  const parts: Part[] = [];
  let p = from;
  while (p + 8 <= b.length) {
    const size = b.readUInt32LE(p + 4);
    const end = p + 8 + size + (size % 2);
    parts.push({
      type: b.toString('latin1', p, p + 4),
      data: b.subarray(p + 8, p + 8 + size),
      whole: b.subarray(p, end),
    });
    p = end;
  }
  return parts;
}

/** The segments before the first scan. */
function jpegParts(b: Buffer): Part[] {
  const parts: Part[] = [];
  let p = 2;
  while (p + 4 <= b.length && b[p] === 0xff && b[p + 1] !== 0xda) {
    if (b[p + 1] === 0xff) {
      p += 1;
    } else {
      const end = p + 2 + b.readUInt16BE(p + 2);
      parts.push({
        type: b[p + 1].toString(16),
        data: b.subarray(p + 4, end),
        whole: b.subarray(p, end),
      });
      p = end;
    }
  }
  return parts;
}

function exifOf(bytes: Buffer, type: ThumbType): Buffer | undefined {
  if (type === 'image/png') {
    return pngParts(bytes).find((part) => part.type === 'eXIf')?.data;
  }
  if (type === 'image/webp') {
    return webpParts(bytes).find((part) => part.type === 'EXIF')?.data;
  }
  return jpegParts(bytes).find(
    (part) =>
      part.type === 'e1' && part.data.toString('latin1', 0, 6) === 'Exif\0\0',
  )?.data;
}

const FRAME_HEAD = 16;

function losslessBytes(parts: readonly Part[]): number {
  return parts.reduce((sum, part) => {
    if (part.type === 'VP8L' || part.type === 'ALPH') {
      return sum + part.data.length;
    }
    return part.type === 'ANMF'
      ? sum + losslessBytes(webpParts(part.data, FRAME_HEAD))
      : sum;
  }, 0);
}

/** An animated WebP with only its header and frames. */
function cleanAnimation(parts: readonly Part[]): Buffer {
  const kept = parts
    .filter(({ type }) => ['VP8X', 'ANIM', 'ANMF'].includes(type))
    .map(({ whole }) => Buffer.from(whole));
  // No colour profile, EXIF or XMP is left to announce.
  kept[0][8] &= ~(0x20 | 0x08 | 0x04);
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...kept]);
  const head = Buffer.from('RIFF\0\0\0\0', 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

export interface CleanPicture {
  /** Image data only: no text, colour profile, EXIF or anything after it. */
  bytes: Buffer;
  /** The rotation tag it had, 1 when none. */
  orientation: number;
}

/**
 * What the decoder is given instead of the file itself. Extras can be packed:
 * a 120 KB PNG can carry 120 MB of text, and the decoder unpacks all of it.
 * A stored ban photo lost its extras the same way (stripImageMetadata).
 * Undefined when the file is not well formed, or is a WebP with too much
 * lossless data. Never throws.
 */
export function cleanPicture(
  bytes: Buffer,
  type: ThumbType,
): CleanPicture | undefined {
  const parts = type === 'image/webp' ? webpParts(bytes) : [];
  if (losslessBytes(parts) > LOSSLESS_WEBP_MAX_BYTES) {
    return undefined;
  }
  const exif = exifOf(bytes, type);
  const animated =
    parts[0]?.type === 'VP8X' &&
    parts[0].data.length >= 10 &&
    (parts[0].data[0] & 0x02) !== 0;
  const clean = animated ? cleanAnimation(parts) : stripImageMetadata(bytes);
  return (
    clean && { bytes: clean, orientation: (exif && rotationIn(exif)) ?? 1 }
  );
}
