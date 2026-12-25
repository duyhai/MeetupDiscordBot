/**
 * Draws the fixed words of the alert pictures (src/lib/alertPhotos/words):
 * white on black, one PNG per word. Run on a computer with fonts when a word
 * changes, and commit the result: the server has none to draw with.
 *
 *   yarn tsx scripts/makeAlertPhotoWords.ts
 */
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const WORDS: Record<string, { text: string; px: number }> = {
  'ban-photo': { text: 'Ban record photo', px: 30 },
  'person-now': { text: 'This person now', px: 30 },
  'ban-none': { text: 'No photo on\nthe ban record', px: 40 },
  'ban-unavailable': { text: 'Not\navailable', px: 40 },
  before: { text: 'Before', px: 24 },
  after: { text: 'After', px: 24 },
  arrow: { text: '→', px: 44 },
  none: { text: 'No photo', px: 21 },
  removed: { text: 'Photo\nremoved', px: 21 },
  'not-saved': { text: 'Not\nsaved', px: 21 },
  unavailable: { text: 'Not\navailable', px: 21 },
  ...Object.fromEntries(
    Array.from({ length: 24 }, (_, i) => [
      `n${i + 1}`,
      { text: String(i + 1), px: 30 },
    ]),
  ),
};

for (const [name, { text, px }] of Object.entries(WORDS)) {
  const file = fileURLToPath(
    new URL(`../src/lib/alertPhotos/words/${name}.png`, import.meta.url),
  );
  // The words' see-through layer is their shape.
  // eslint-disable-next-line no-await-in-loop
  await sharp({
    text: {
      text,
      font: `Helvetica Bold ${px}`,
      align: 'centre',
      rgba: true,
      dpi: 72,
    },
  })
    .extractChannel('alpha')
    .toColourspace('b-w')
    .png({ compressionLevel: 9 })
    .toFile(file);
}
