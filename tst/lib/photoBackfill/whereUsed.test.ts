/**
 * Marking people as photo-checked has one way in: the Photo checks page,
 * which asks Discord about the leader on every request. No job, command or
 * script may save, undo or list on its own.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const OWN = /^src\/lib\/(photoBackfill\/|repositories\/postgresPhotoBackfill)/;
const NAMED = /photoBackfill|photo_check_(batches|log)|[kK]nownPeople/i;

function filesUnder(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(ROOT, rel)).isDirectory()) {
      return name === 'node_modules' ? [] : filesUnder(rel);
    }
    return /\.(ts|js|mjs|cjs|sh|json)$/.test(rel) ? [rel] : [];
  });
}

describe('where the photo backfill is used', () => {
  const files = [
    ...filesUnder('src'),
    ...filesUnder('scripts'),
    'package.json',
  ];
  const naming = files.filter((rel) =>
    NAMED.test(readFileSync(path.join(ROOT, rel), 'utf8')),
  );

  it('its own files write no log lines: errors can name members', () => {
    for (const rel of naming.filter((file) => OWN.test(file))) {
      expect(
        readFileSync(path.join(ROOT, rel), 'utf8').match(
          /\blogger\b|\bLogger\b|console\./g,
        ) ?? [],
        rel,
      ).toEqual([]);
    }
  });

  it('its own files are found, so the search works', () => {
    expect(naming.filter((rel) => OWN.test(rel)).length).toBeGreaterThan(1);
  });

  it('only by the page and what wires it', () => {
    expect(naming.filter((rel) => !OWN.test(rel)).sort()).toEqual([
      'src/web/dashboardDeps.ts',
      'src/web/routes/photoChecks.ts',
    ]);
  });
});
