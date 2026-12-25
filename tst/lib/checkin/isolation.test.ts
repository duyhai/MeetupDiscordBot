/**
 * Guards around host check-in, read from the source files themselves:
 *   - the no-show report and the staff no-show workspace reach check-in
 *     through one file only, src/lib/noShows/facts.ts, which gives nothing
 *     while the switch `no-shows-both-sources` is off (the numbers
 *     themselves are compared in tst/integration/checkinIsolation.test.ts);
 *   - check-in does not know bans exist, so a host can never be shown
 *     anything about one;
 *   - check-in never writes to Meetup, and never posts to Discord except
 *     through the alert it is handed.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
/** The one way from the staff numbers to our own marks, behind its switch. */
const FACTS = 'src/lib/noShows/facts.ts';
const FACTS_REPO = 'src/lib/repositories/postgresNoShowSourcesRepository.ts';
const NUMBERS = [
  ...filesUnder('src/lib/noShows').filter((rel) => rel !== FACTS),
  ...filesUnder('src/lib/reports'),
  ...filesUnder('src/lib/workspace'),
  'src/lib/helpers/noShowReport.ts',
  'src/lib/repositories/postgresNoShowWorkspaceRepository.ts',
  'src/lib/repositories/postgresReportSnapshotRepository.ts',
  'src/lib/repositories/postgresSuspensionRepository.ts',
];

/** Code about bans or suspensions, by where it lives or what it is called. */
const BAN_CODE =
  /\/bans?\/|\/suspensions?\/|[bB]an(Repository|Watch|nedTab)|routes\/bans\.ts|[sS]uspension/;
/**
 * Where following imports stops: the shell every host page shares. It
 * hands a check-in route the session and the page frame and nothing else,
 * and it is not check-in's to wire (it reaches the whole dashboard).
 */
const SHELL = ['src/web/host/hostRouter.ts', 'src/web/host/hostPageKit.ts'];
/**
 * The host site's shared services reach the whole staff dashboard, so the
 * walk stops there too, and the test pins the only names check-in takes
 * from it instead.
 */
const SERVICES = 'src/web/host/hostServices.ts';
const SERVICE_NAMES = ['alertVia'];

/** The repo file an import names, when it names one. */
function resolved(from: string, rel: string): string | undefined {
  if (!from.startsWith('.')) {
    return undefined;
  }
  const next = path
    .relative(ROOT, path.resolve(ROOT, path.dirname(rel), from))
    .replace(/\.js$/, '.ts');
  return existsSync(path.join(ROOT, next)) ? next : undefined;
}

/** Every file reached from `starts` by imports, with the file that led there. */
function reachedFrom(starts: readonly string[]): Map<string, string | null> {
  const seen = new Map<string, string | null>();
  const todo = starts.map((rel): [string, string | null] => [rel, null]);
  for (let next = todo.pop(); next; next = todo.pop()) {
    const [rel, via] = next;
    if (!seen.has(rel)) {
      seen.set(rel, via);
      if (!SHELL.includes(rel) && rel !== SERVICES) {
        importsOf(rel).forEach((from) => {
          const next = resolved(from, rel);
          if (next) {
            todo.push([next, rel]);
          }
        });
      }
    }
  }
  return seen;
}

/** How a file was reached, for the failure message. */
function chain(seen: Map<string, string | null>, rel: string): string {
  const steps: string[] = [];
  for (let at: string | null | undefined = rel; at; at = seen.get(at)) {
    steps.push(at);
  }
  return steps.join(' <- ');
}

/**
 * What production hands the check-in routes: the text of hostDeps.ts from
 * the check-in reader to the end of checkinRouteDeps, and the files that
 * text's names are imported from.
 */
function wiring(): { text: string; files: string[]; services: string[] } {
  const rel = 'src/web/host/hostDeps.ts';
  const source = read(rel);
  const from = source.indexOf('const checkinEvents');
  const fn = source.indexOf('export function checkinRouteDeps');
  const to = source.indexOf('\n}\n', fn);
  expect(from).toBeGreaterThan(-1);
  expect(fn).toBeGreaterThan(from);
  expect(to).toBeGreaterThan(fn);
  const text = source.slice(from, to);
  const files: string[] = [];
  const services: string[] = [];
  for (const match of source.matchAll(
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g,
  )) {
    const names = match[1]
      .split(',')
      .map(
        (name) =>
          name
            .trim()
            .split(/\s+as\s+/)
            .pop() ?? '',
      )
      .filter(Boolean);
    const file = resolved(match[2], rel);
    const used = names.filter((name) => new RegExp(`\\b${name}\\b`).test(text));
    if (file && used.length > 0) {
      files.push(file);
      if (file === SERVICES) {
        services.push(...used);
      }
    }
  }
  return { text, files, services };
}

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

  it('the no-show report and the staff workspace never import check-in or name its tables, but for the one facts file', () => {
    for (const rel of NUMBERS) {
      const text = read(rel);
      expect(
        importsOf(rel).filter((from) =>
          /checkin|NoShowSourcesRepository/i.test(from),
        ),
        rel,
      ).toEqual([]);
      expect(
        text.match(
          /member_photo_checks|event_checkin_[a-z]+|no_show_(?:decision|forgiveness)[a-z_]*|PostgresCheckinRepository/g,
        ) ?? [],
        rel,
      ).toEqual([]);
    }
  });

  it('only the facts file reads our marks for the numbers, and it asks the switch first', () => {
    const readers = filesUnder('src').filter((rel) =>
      importsOf(rel).some((from) => resolved(from, rel) === FACTS_REPO),
    );
    expect(readers).toEqual([FACTS]);
    const text = read(FACTS);
    // Every way in starts with the switch, before any table is touched.
    const waysIn = [...text.matchAll(/export async function (\w+)\(/g)].map(
      (match) => match[1],
    );
    expect(waysIn.sort()).toEqual([
      'changedNoShowReports',
      'decideNoShow',
      'forgiveNoShow',
      'hostForgivenessOutlived',
      'liveNoShowSide',
      'openAttendanceFacts',
      'openNoShowSiteFacts',
      'waitingNoShowMarks',
    ]);
    for (const name of waysIn) {
      const body = text.slice(text.indexOf(`function ${name}(`));
      const asks = body.search(/await switchedOn\(deps(?:, limit)?\)/);
      expect(asks, name).toBeGreaterThan(-1);
      expect(body.indexOf('deps.sources()'), name).toBeGreaterThan(asks);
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

  it('nothing check-in imports, however far down, is ban code', () => {
    const seen = reachedFrom(CHECKIN_FILES);
    // It followed real imports: the store, the Meetup read, the page kit.
    expect(seen.size).toBeGreaterThan(CHECKIN_FILES.length + 10);
    expect(seen.has('src/lib/fees/rsvpRead.ts')).toBe(true);
    expect(
      [...seen.keys()]
        .filter((rel) => BAN_CODE.test(rel))
        .map((rel) => chain(seen, rel)),
    ).toEqual([]);
  });

  it('what production hands the check-in routes reaches no ban code either', () => {
    const { text, files, services } = wiring();
    // The block is the one meant: it names the store and the photo reads.
    expect(text).toContain('PostgresCheckinRepository.instance()');
    expect(text).toContain('meetupPhotoThumb');
    expect(files).toEqual(
      expect.arrayContaining([
        'src/lib/repositories/postgresCheckinRepository.ts',
        'src/lib/repositories/postgresIdentityRepository.ts',
        'src/lib/checkin/meetupEvent.ts',
      ]),
    );
    expect(text.match(/\bbann?(ed|s)?\b|[sS]uspension/gi) ?? []).toEqual([]);
    // From the shared services: the flags, the alert and the Discord
    // client, and nothing else. A new name here is a deliberate edit.
    expect(services.sort()).toEqual(SERVICE_NAMES);
    expect(files.filter((rel) => BAN_CODE.test(rel))).toEqual([]);
    const seen = reachedFrom(files);
    expect(
      [...seen.keys()]
        .filter((rel) => BAN_CODE.test(rel))
        .map((rel) => chain(seen, rel)),
    ).toEqual([]);
  });

  it('the guard would catch a ban read wired in through the deps', () => {
    // The same walk, started from files that do read bans.
    for (const rel of [
      'src/web/routes/bannedTab.ts',
      'src/lib/bans/service.ts',
    ]) {
      const seen = reachedFrom([rel]);
      expect(
        [...seen.keys()].filter((file) => BAN_CODE.test(file)).length,
        rel,
      ).toBeGreaterThan(0);
    }
    const viaDeps = reachedFrom(['src/web/host/hostDeps.ts']);
    expect(
      [...viaDeps.keys()].some((file) => /postgresBanRepository/.test(file)),
    ).toBe(true);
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
