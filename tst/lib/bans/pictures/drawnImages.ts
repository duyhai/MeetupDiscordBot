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

/**
 * Kinds of profile picture, each hard in its own way. 'white', 'mid',
 * 'busy' and 'dark': the same simple figure of ellipses, on a plain light
 * wall, a plain mid-tone wall, a busy background, or in a dark room.
 * 'logo': a few flat shapes round the middle of one colour. 'letter': one
 * letter on one colour, as default avatars are.
 */
export const PICTURE_KINDS = [
  'white',
  'mid',
  'busy',
  'dark',
  'logo',
  'letter',
] as const;
export type PictureKind = (typeof PICTURE_KINDS)[number];

const TONES: Rgb[] = [
  [246, 215, 189],
  [238, 195, 160],
  [224, 172, 131],
  [201, 143, 99],
  [168, 111, 69],
  [125, 78, 46],
];
const TOPS: Rgb[] = [
  [21, 17, 15],
  [42, 28, 20],
  [75, 48, 29],
  [123, 82, 48],
  [185, 138, 80],
  [138, 138, 138],
];

/** A 5x7 letter shape per index, 26 of them, each a distinct pattern. */
const LETTERS = [
  '0e11111f111111',
  '1e11111e11111e',
  '0e11101010110e',
  '1e11111111111e',
  '1f10101e10101f',
  '1f10101e101010',
  '0e11101713110f',
  '1111111f111111',
  '0e04040404040e',
  '0702020202120c',
  '11121418141211',
  '1010101010101f',
  '111b1515111111',
  '11191513111111',
  '0e11111111110e',
  '1e11111e101010',
  '0e11111115120d',
  '1e11111e141211',
  '0f10100e01011e',
  '1f040404040404',
  '1111111111110e',
  '11111111110a04',
  '11111115151b11',
  '11110a040a1111',
  '11110a04040404',
  '1f01020408101f',
];

function drawLetter(r: () => number, size: number): Promise<Buffer> {
  const rows = LETTERS[Math.floor(r() * LETTERS.length)];
  const back = colour(r);
  return paint(size, (x, y) => {
    const column = Math.floor((x - 0.3) / 0.08);
    const row = Math.floor((y - 0.22) / 0.08);
    const on =
      column >= 0 &&
      column < 5 &&
      row >= 0 &&
      row < 7 &&
      ((Number.parseInt(rows.slice(row * 2, row * 2 + 2), 16) >> (4 - column)) &
        1) ===
        1;
    return on ? [255, 255, 255] : back;
  });
}

function drawLogo(r: () => number, size: number): Promise<Buffer> {
  const back = r() < 0.5 ? ([255, 255, 255] as Rgb) : colour(r);
  const shapes = Array.from({ length: 2 + Math.floor(r() * 4) }, () => ({
    x: 0.5 + (r() - 0.5) * 0.3,
    y: 0.5 + (r() - 0.5) * 0.3,
    w: 0.05 + r() * 0.3,
    h: 0.05 + r() * 0.3,
    round: r() < 0.5,
    fill: colour(r),
  }));
  return drawShapes(size, back, back, 0, shapes);
}

function drawFigure(
  r: () => number,
  kind: PictureKind,
  size: number,
): Promise<Buffer> {
  const between = (a: number, b: number) => a + r() * (b - a);
  const pick = (list: Rgb[]) => list[Math.floor(r() * list.length)];
  // A dark room dims everything in it.
  const light = kind === 'dark' ? between(0.12, 0.35) : 1;
  const lit = (c: Rgb): Rgb => c.map((v) => v * light) as Rgb;
  const wall = {
    white: between(225, 250),
    mid: between(110, 220),
    dark: between(20, 120),
    busy: 128,
    logo: 0,
    letter: 0,
  }[kind];
  const tint = (d: number): Rgb =>
    [0, 1, 2].map(() => wall + d + between(-6, 6)) as Rgb;
  const from = tint(0);
  const to = tint(between(-25, 5));
  const s = between(0.65, 1.35);
  const x = 0.5 + between(-0.117, 0.117);
  const y = 0.417 + between(-0.083, 0.083);
  const tone = pick(TONES);
  const top = pick(TOPS);
  const w = 0.16 * s * between(0.88, 1.1);
  const h = 0.207 * s * between(0.92, 1.08);
  const clothes: Shape = {
    x: x + between(-0.027, 0.027),
    y: y + 0.583 * s,
    w: between(0.3, 0.417) * s,
    h: between(0.267, 0.333) * s,
    round: true,
    fill: colour(r),
  };
  const long: Shape[] =
    r() < 0.5
      ? [
          {
            x,
            y: y + 0.06 * s,
            w: w * between(1.2, 1.5),
            h: h * between(1.3, 1.8),
            round: true,
            fill: top,
          },
        ]
      : [];
  const behind: Shape[] =
    kind === 'busy'
      ? Array.from({ length: 14 }, () => ({
          x: r(),
          y: r(),
          w: between(0.05, 0.27),
          h: between(0.05, 0.27),
          round: false,
          fill: colour(r),
        }))
      : [];
  // Last is on top.
  const shapes = [
    ...behind,
    ...long,
    {
      x,
      y: y + 0.217 * s,
      w: 0.06 * s,
      h: 0.083 * s,
      round: false,
      fill: tone,
    },
    clothes,
    { x, y: y - 0.047 * s, w: w * 1.12, h: h * 1.08, round: true, fill: top },
    { x, y: y + 0.02 * s, w, h: h * 0.93, round: true, fill: tone },
  ].map((shape) => ({ ...shape, fill: lit(shape.fill) }));
  return drawShapes(size, lit(from), lit(to), r() * Math.PI * 2, shapes);
}

/** One picture of a kind; another seed is another picture. */
export function drawKind(
  kind: PictureKind,
  seed: number,
  size = DRAWN_SIZE,
): Promise<Buffer> {
  const r = seeded(Math.imul(seed, 7919) + 13 * PICTURE_KINDS.indexOf(kind));
  if (kind === 'letter') {
    return drawLetter(r, size);
  }
  return kind === 'logo' ? drawLogo(r, size) : drawFigure(r, kind, size);
}

/**
 * The hardest dark case: only a head and shoulders on a dark wall, dimmed
 * until the whole picture's average brightness is `brightness` of 255. Size,
 * sideways place and colours differ, and there is little else to go by.
 */
export function drawDim(
  seed: number,
  brightness: number,
  size = DRAWN_SIZE,
): Promise<Buffer> {
  const r = seeded(Math.imul(seed, 6151) + 97);
  // Nearly black, so that all there is to see is the figure.
  const wall = colour(r).map((v) => v * 0.15) as Rgb;
  const s = 0.85 + r() * 0.3;
  const x = 0.44 + r() * 0.12;
  const shapes: Shape[] = [
    { x, y: 1, w: 0.36 * s, h: 0.36 * s, round: true, fill: colour(r) },
    {
      x,
      y: 0.45,
      w: 0.17 * s,
      h: 0.22 * s,
      round: true,
      fill: TONES[Math.floor(r() * TONES.length)],
    },
  ];
  const at = (px: number, py: number): Rgb =>
    [...shapes].reverse().find((shape) => inside(shape, px, py))?.fill ?? wall;
  let sum = 0;
  for (let i = 0; i < 48 * 48; i += 1) {
    const [red, green, blue] = at(
      ((i % 48) + 0.5) / 48,
      (Math.floor(i / 48) + 0.5) / 48,
    );
    sum += 0.299 * red + 0.587 * green + 0.114 * blue;
  }
  const light = brightness / (sum / (48 * 48));
  return paint(size, (px, py) => at(px, py).map((v) => v * light) as Rgb);
}
