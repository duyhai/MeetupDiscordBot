/**
 * Guards around host check-in, read from the source files themselves:
 *   - the no-show report and the staff no-show workspace do not know
 *     check-in exists, so check-in can never change their numbers (the
 *     numbers themselves are compared in
 *     tst/integration/checkinIsolation.test.ts);
 *   - check-in does not know bans exist, so a host can never be shown
 *     anything about one;
 *   - check-in never writes to Meetup, and never posts to Discord except
 *     through the alert it is handed.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');

function filesUnder(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(ROOT, rel)).isDirectory()) {
      return filesUnder(rel);
    }
    return rel.endsWith('.ts') ? [rel] : [];
  });
}
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');
/** What a file imports, statically or with import(). */
const importsOf = (rel: string) =>
  [...read(rel).matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)].map(
    (match) => match[1],
  );

const CHECKIN_FILES = [
  ...filesUnder('src/lib/checkin'),
  ...filesUnder('src/web/host').filter((rel) =>
    path.basename(rel).startsWith('checkin'),
  ),
  'src/lib/repositories/postgresCheckinRepository.ts',
];
const NUMBERS = [
  ...filesUnder('src/lib/reports'),
  ...filesUnder('src/lib/workspace'),
  'src/lib/helpers/noShowReport.ts',
  'src/lib/repositories/postgresNoShowWorkspaceRepository.ts',
  'src/lib/repositories/postgresReportSnapshotRepository.ts',
  'src/lib/repositories/postgresSuspensionRepository.ts',
];

describe('check-in isolation', () => {
  it('looks at the files it means to', () => {
    expect(CHECKIN_FILES).toEqual(
      expect.arrayContaining([
        'src/lib/checkin/service.ts',
        'src/lib/checkin/notes.ts',
        'src/lib/checkin/meetupEvent.ts',
        'src/web/host/checkinRoutes.ts',
        'src/web/host/checkinPage.ts',
      ]),
    );
    expect(NUMBERS.length).toBeGreaterThan(15);
  });

  it('the no-show report and the staff workspace never import check-in or name its tables', () => {
    for (const rel of NUMBERS) {
      const text = read(rel);
      expect(
        importsOf(rel).filter((from) => /checkin/i.test(from)),
        rel,
      ).toEqual([]);
      expect(
        text.match(
          /member_photo_checks|event_checkin_[a-z]+|PostgresCheckinRepository/g,
        ) ?? [],
        rel,
      ).toEqual([]);
    }
  });

  it('check-in never imports the ban code or names a ban table', () => {
    for (const rel of CHECKIN_FILES) {
      const text = read(rel);
      expect(
        importsOf(rel).filter((from) =>
          /\/bans?\/|ban(Repository|Watch)/i.test(from),
        ),
        rel,
      ).toEqual([]);
      expect(
        text.match(/member_ban[a-z_]*|PostgresBanRepository|suspension/gi) ??
          [],
        rel,
      ).toEqual([]);
      // Not even the word, in code or in copy a host could be shown.
      expect(text.match(/\bbann?(ed|s)?\b/gi) ?? [], rel).toEqual([]);
    }
  });

  it('check-in reads Meetup and never writes to it', () => {
    for (const rel of CHECKIN_FILES) {
      expect(read(rel).match(/\bmutation\b|\.mutate\(/gi) ?? [], rel).toEqual(
        [],
      );
    }
    // The only two Meetup calls it has are queries.
    const calls = read('src/lib/checkin/meetupEvent.ts').match(
      /meetup\.[A-Za-z]+/g,
    );
    expect([...new Set(calls)].sort()).toEqual([
      'meetup.getEventForCheckin',
      'meetup.getEventRsvpsForCheckin',
    ]);
    const queries = read('src/lib/client/meetup/queries.ts');
    for (const name of ['getEventForCheckin', 'getEventRsvpsForCheckin']) {
      const at = queries.indexOf(`export const ${name} `);
      expect(at, name).toBeGreaterThan(-1);
      const body = queries.slice(at, queries.indexOf('`;', at));
      expect(body).toMatch(/\bquery\b/);
      expect(body).not.toMatch(/\bmutation\b/);
    }
  });

  it('check-in posts to Discord only through the alert it is handed, with no content and no pings', () => {
    for (const rel of CHECKIN_FILES) {
      const text = read(rel);
      expect(
        importsOf(rel).filter((from) => /discord\.js|discordx/.test(from)),
        rel,
      ).toEqual([]);
      expect(
        text.match(/allowedMentions|<@&?|@everyone|@here/g) ?? [],
        rel,
      ).toEqual([]);
    }
  });
});
