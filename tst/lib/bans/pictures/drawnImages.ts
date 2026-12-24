import sharp from 'sharp';

// Pictures for the reused-picture tests, drawn from numbers: gradients,
// blobs and boxes. Never a photo, and never of a person.

export const DRAWN_SIZE = 192;

/** A small seeded generator (mulberry32): the same seed, the same picture. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rgb = [number, number, number];

function paint(
  size: number,
  colourAt: (x: number, y: number) => Rgb,
): Promise<Buffer> {
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const at = (y * size + x) * 3;
      const rgb = colourAt((x + 0.5) / size, (y + 0.5) / size);
      for (let c = 0; c < 3; c += 1) {
        raw[at + c] = Math.max(0, Math.min(255, Math.round(rgb[c])));
      }
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 3 } })
    .png()
    .toBuffer();
}

const colour = (r: () => number): Rgb => [r() * 255, r() * 255, r() * 255];

interface Shape {
  x: number;
  y: number;
  w: number;
  h: number;
  round: boolean;
  fill: Rgb;
}

const inside = (s: Shape, x: number, y: number): boolean => {
  const dx = (x - s.x) / s.w;
  const dy = (y - s.y) / s.h;
  return s.round
    ? dx * dx + dy * dy <= 1
    : Math.abs(dx) <= 1 && Math.abs(dy) <= 1;
};

function drawShapes(
  size: number,
  from: Rgb,
  to: Rgb,
  angle: number,
  shapes: Shape[],
) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return paint(size, (x, y) => {
    for (let i = shapes.length - 1; i >= 0; i -= 1) {
      if (inside(shapes[i], x, y)) {
        return shapes[i].fill;
      }
    }
    const t = Math.max(0, Math.min(1, 0.5 + (x - 0.5) * cos + (y - 0.5) * sin));
    return [0, 1, 2].map((c) => from[c] + (to[c] - from[c]) * t) as Rgb;
  });
}

/** A gradient with 3 to 10 shapes anywhere. */
export function drawScene(seed: number, size = DRAWN_SIZE): Promise<Buffer> {
  const r = seeded(seed);
  const shapes = Array.from({ length: 3 + Math.floor(r() * 8) }, () => ({
    x: r(),
    y: r(),
    w: 0.05 + r() * 0.3,
    h: 0.05 + r() * 0.3,
    round: r() < 0.5,
    fill: colour(r),
  }));
  return drawShapes(size, colour(r), colour(r), r() * Math.PI * 2, shapes);
}

/**
 * The hard case: every picture has the same layout (one round shape over one
 * wide shape, in the middle), as profile pictures often do. Only colours,
 * sizes, places and a few small shapes differ.
 */
export function drawCentred(seed: number, size = DRAWN_SIZE): Promise<Buffer> {
  const r = seeded(seed ^ 0x5bd1e995);
  const x = 0.42 + r() * 0.16;
  const shapes: Shape[] = Array.from({ length: Math.floor(r() * 5) }, () => ({
    x: r(),
    y: r(),
    w: 0.04 + r() * 0.2,
    h: 0.04 + r() * 0.2,
    round: r() < 0.5,
    fill: colour(r),
  }));
  shapes.push(
    {
      x,
      y: 1,
      w: 0.3 + r() * 0.2,
      h: 0.25 + r() * 0.15,
      round: true,
      fill: colour(r),
    },
    {
      x,
      y: 0.4 + r() * 0.1,
      w: 0.15 + r() * 0.1,
      h: 0.2 + r() * 0.1,
      round: true,
      fill: colour(r),
    },
  );
  return drawShapes(size, colour(r), colour(r), r() * Math.PI * 2, shapes);
}

/** One colour all over. */
export function drawFlat(fill: Rgb, size = DRAWN_SIZE): Promise<Buffer> {
  return paint(size, () => fill);
}

/** One colour with faint noise: nothing a person would call a picture. */
export function drawFaintNoise(
  seed: number,
  strength: number,
  size = DRAWN_SIZE,
): Promise<Buffer> {
  const r = seeded(seed);
  const base = 40 + r() * 170;
  return paint(size, () => {
    const v = base + (r() - 0.5) * 2 * strength;
    return [v, v, v];
  });
}
