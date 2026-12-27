/**
 * New members, for the 1.5 Leadership Team: who the bot first saw in the
 * Meetup group in the last 30 days, with the ones whose name or account is
 * on the ban list first, beside that ban. It only reads. A person decides;
 * nothing on this page acts on anyone. Behind `ban-watch`.
 *
 * What puts someone under "To check" is the ban watch's own matcher
 * (lib/bans/watch/match.ts) over the active bans, asked when the page opens,
 * so a lifted ban gives no label. Close names show here only: the watch itself
 * alerts on ids. This page only shows pictures.
 */
import express, { RequestHandler, Response } from 'express';

import { BanWatchEntry, isCertainReason } from '../../lib/bans/types.js';
import {
  BanMatch,
  buildBanIndex,
  matchSubject,
  namesNearMatch,
} from '../../lib/bans/watch/match.js';
import {
  NEW_MEMBER_DAYS,
  NEW_MEMBER_RUN_MAX,
  utcDay,
} from '../../lib/bans/watch/newMembers.js';
import { visibleSkeleton } from '../../lib/helpers/identity/names.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import type {
  NewMemberBan,
  NewMemberRun,
  PostgresNewMemberRepository,
} from '../../lib/repositories/postgresNewMemberRepository.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, SafeUrl, html, localUrl, memberText } from '../html.js';
import { sniffImageType } from '../images.js';
import { meetupProfileUrl } from '../links.js';
import { dashboardPage, load, loadOptional, notFound } from '../pageKit.js';
import { PAGE_SIZE, pageNav, parsePage } from '../paging.js';
import { banPhotoPath, bannedTabPath } from './bannedTab.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { LeadershipDisplayCache } from './workspace.js';
import { LeadershipAnswer, leadershipOf } from './workspaceActions.js';

/** What the page and its photo route read, on DashboardPageDeps. */
export interface NewMembersPageDeps {
  /** Whether `ban-watch` lets leadership in. Absent: the page is not found. */
  banWatchOn?: () => Promise<boolean>;
  /** Each may reject: the page then says the list can't be read. */
  newMembers?: {
    store: () => Promise<
      Pick<
        PostgresNewMemberRepository,
        'sightingsSince' | 'runsSince' | 'listedMemberId' | 'activeBans'
      >
    >;
    /** Every active ban, for the matcher. */
    watchList: () => Promise<BanWatchEntry[]>;
    /** Their stored names, and who has a stored picture. */
    members: (
      memberIds: readonly string[],
    ) => Promise<
      ReadonlyMap<string, { name: string | null; hasPhoto: boolean }>
    >;
    /** One stored picture. Nothing is ever fetched from Meetup for this page. */
    photo: (memberId: string) => Promise<Buffer | undefined>;
  };
}

/** Why someone is under "To check", with the ban to compare them with. */
interface Check {
  ban: NewMemberBan;
  label: SafeHtml;
  why: string;
}

interface Person {
  /** Their row's number, for the picture's address. */
  id: number;
  memberId: string;
  /** What to call them: never blank. */
  name: string;
  /** The name they were first seen with, when it is another one. */
  earlierName?: string;
  firstSeenOn: string;
  hasPhoto: boolean;
  /** Empty: nothing about them is close to a ban. */
  checks: Check[];
}

export interface NewMembersView {
  /** Newest first. */
  people: Person[];
  runs: NewMemberRun[];
}

/** Characters that draw nothing and are not in visibleSkeleton's list. */
const DRAWS_NOTHING = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** `name` trimmed, or undefined when a reader would see nothing. */
function readable(name: string | null | undefined): string | undefined {
  return visibleSkeleton(name ?? '')
    .replace(DRAWS_NOTHING, '')
    .trim() === ''
    ? undefined
    : name?.trim();
}

interface Match extends BanMatch {
  /** The name that was compared. */
  name: string;
  /** Whether that is the name they were first seen with, not today's. */
  earlier: boolean;
}

/** The bans close to today's name or account, then those close to the first-seen name; one match per ban. */
function matchesOf(
  index: ReturnType<typeof buildBanIndex>,
  meetupId: string,
  name: string,
  firstName: string,
): Match[] {
  const now = matchSubject(index, { meetupId, name });
  const found = new Set(now.map((match) => match.banId));
  const first = matchSubject(index, { name: firstName });
  return [
    ...now.map((match) => ({ ...match, name, earlier: false })),
    ...first
      .filter((match) => !found.has(match.banId))
      .map((match) => ({ ...match, name: firstName, earlier: true })),
  ];
}

/** The label's words. A reason that is not here gives no label. */
function labelOf(
  match: Match,
  ban: NewMemberBan,
  entry: BanWatchEntry | undefined,
  mainAccount: boolean,
): SafeHtml | undefined {
  if (match.reason === 'meetup-id') {
    return mainAccount
      ? html`Check: same Meetup account as ban #${ban.id}`
      : html`Check: same as another Meetup account on ban #${ban.id}`;
  }
  if (match.reason !== 'name') {
    return undefined;
  }
  // The card shows the ban's main name. When that is not the close one, two
  // unlike names would stand side by side: say which one it was.
  const other = namesNearMatch(match.name, ban.memberName)
    ? undefined
    : entry?.names.find((name) => namesNearMatch(match.name, name));
  const whose = match.earlier ? 'earlier name' : 'name';
  return other === undefined
    ? html`Check: ${whose} close to ban #${ban.id}`
    : html`Check: ${whose} close to another name on ban #${ban.id}:
      ${memberText(other)}`;
}

function checkOf(
  match: Match,
  ban: NewMemberBan,
  entry: BanWatchEntry | undefined,
  memberId: string,
): Check | undefined {
  const mainAccount = ban.memberId.trim() === memberId;
  const label = labelOf(match, ban, entry, mainAccount);
  if (label === undefined) {
    return undefined;
  }
  let why =
    'Many people share a name, so this is most likely someone else. Compare first.';
  if (isCertainReason(match.reason)) {
    why = mainAccount
      ? 'The account number is the one on the ban record.'
      : 'The account number is one of those on the ban record.';
  }
  return { ban, label, why };
}

/** Reads the list, then everyone's names and the bans they are close to. */
export async function readNewMembers(
  deps: NonNullable<NewMembersPageDeps['newMembers']>,
  now: Date,
): Promise<NewMembersView> {
  const store = await deps.store();
  const since = utcDay(now, NEW_MEMBER_DAYS);
  // One read after another: the dashboard pool is small.
  const runs = await store.runsSince(since);
  const sightings = await store.sightingsSince(since);
  const watched = await deps.watchList();
  const entries = new Map(watched.map((entry) => [entry.banId, entry]));
  const index = buildBanIndex(watched);
  const members = await deps.members(sightings.map((s) => s.memberId));
  const found = sightings.map((seen) => {
    const stored = members.get(seen.memberId);
    // The name as of the last sweep: the one the daily alerts compare too.
    const current = readable(stored?.name);
    const first = readable(seen.name);
    return {
      id: seen.id,
      memberId: seen.memberId,
      name: current ?? first ?? `Member ${seen.memberId}`,
      earlierName:
        current !== undefined && first !== current ? first : undefined,
      firstSeenOn: seen.firstSeenOn,
      hasPhoto: stored?.hasPhoto === true,
      matches: matchesOf(
        index,
        seen.memberId,
        stored?.name || seen.name,
        seen.name,
      ),
    };
  });
  const bans = new Map(
    (
      await store.activeBans([
        ...new Set(found.flatMap((p) => p.matches.map((m) => m.banId))),
      ])
    ).map((ban) => [ban.id, ban]),
  );
  return {
    runs,
    people: found.map(({ matches, ...person }) => ({
      ...person,
      // SEAM (safety/reused-picture): one more reason to check goes in this
      // list as another { ban, label, why }. The card below shows however
      // many there are. NOTHING_CLOSE's first sentence then needs new words.
      checks: matches.flatMap((match) => {
        const ban = bans.get(match.banId);
        const check =
          ban && checkOf(match, ban, entries.get(match.banId), person.memberId);
        return check ? [check] : [];
      }),
    })),
  };
}

const DAY_LABEL = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

/** 'Oct 5' from '2026-10-05'. */
const dayLabel = (day: string): string =>
  DAY_LABEL.format(new Date(`${day}T00:00:00Z`));

const banListUrl = (): SafeUrl =>
  localUrl(bannedTabPath({ show: 'reference' }));

/** One ban's card in the Reference view (its `ban-<id>` anchor). */
export const banCardUrl = (id: number): SafeUrl =>
  localUrl(`${bannedTabPath({ show: 'reference' })}#ban-${id}`);

function newMemberPhotoPath(id: number): string {
  return dashboardPath(DASHBOARD_PATHS.newMembers).concat(`/${id}/photo`);
}

/**
 * A picture (the name is beside it, so it has no text of its own), or "No
 * photo". A picture that does not load says the same: see img.nm-face in
 * pages.ts.
 */
function face(path: string | undefined): SafeHtml {
  return path === undefined
    ? html`<span class="nm-face">No photo</span>`
    : html`<img
        class="nm-face"
        src="${localUrl(path)}"
        width="140"
        height="140"
        alt=""
        loading="lazy"
      />`;
}

const memberFace = (person: Person): SafeHtml =>
  face(person.hasPhoto ? newMemberPhotoPath(person.id) : undefined);

function meetupLink(person: Person): SafeHtml | '' {
  const href = meetupProfileUrl(person.memberId);
  return href
    ? html`<a
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        aria-label="${`Open on Meetup: ${person.name}`}"
        >Open on Meetup</a
      >`
    : '';
}

const nameOf = (person: Person): SafeHtml =>
  html`<b>${memberText(person.name)}</b>${
      person.earlierName === undefined
        ? ''
        : html` <small>First seen as ${memberText(person.earlierName)}</small>`
    }`;

function checkCard(person: Person): SafeHtml {
  const whys = [...new Set(person.checks.map((check) => check.why))];
  return html`<li>
    ${person.checks.map(
      (check) => html`<span class="badge attn wrap">${check.label}</span> `,
    )}
    <div class="nm-pair">
      <div>
        ${memberFace(person)}
        <small>New, first seen ${dayLabel(person.firstSeenOn)}</small>
        ${nameOf(person)} ${meetupLink(person)}
      </div>
      ${person.checks.map(({ ban }) => {
        const name = readable(ban.memberName) ?? `Member ${ban.memberId}`;
        return html`<div>
          ${face(ban.hasPhoto ? banPhotoPath(ban.id) : undefined)}
          <small>Ban #${ban.id}</small>
          <b>${memberText(name)}</b>
          <a
            href="${banCardUrl(ban.id)}"
            aria-label="${`Open the ban: #${ban.id}, ${name}`}"
            >Open the ban</a
          >
        </div>`;
      })}
    </div>
    ${whys.map((why) => html`<p class="muted">${why}</p>`)}
  </li>`;
}

function personRow(person: Person): SafeHtml {
  return html`<li>
    ${memberFace(person)}
    <div>
      ${nameOf(person)}
      <small>First seen ${dayLabel(person.firstSeenOn)}</small>
    </div>
    ${meetupLink(person)}
  </li>`;
}

const NOTHING_CLOSE =
  'No name or account number here is close to a ban. That does not clear anyone. This list does not compare photos.';

/** The daily run starts at 18:00 UTC; an hour later today's should be in. */
const RUN_DUE_UTC_HOUR = 19;

/** The days after the first check with no check of their own, oldest first. */
export function missedDays(runs: readonly NewMemberRun[], now: Date): string[] {
  if (runs.length === 0) {
    return [];
  }
  const ran = new Set(runs.map((run) => run.day));
  const missed: string[] = [];
  const from = now.getUTCHours() >= RUN_DUE_UTC_HOUR ? 0 : 1;
  for (let back = from; back <= NEW_MEMBER_DAYS; back += 1) {
    const day = utcDay(now, back);
    if (day > runs[0].day && !ran.has(day)) {
      missed.unshift(day);
    }
  }
  return missed;
}

/** What this list does not hold, so that a short or empty one is not misread. */
function gaps(runs: readonly NewMemberRun[], now: Date): SafeHtml[] {
  const notes: SafeHtml[] = [];
  for (const run of runs.filter((r) => r.skipped > 0)) {
    notes.push(
      html`On ${dayLabel(run.day)} the bot saw ${run.skipped} people for the
      first time at once. That is more than ${NEW_MEMBER_RUN_MAX}, so none of
      them were added here. Look at the member list on Meetup.`,
    );
  }
  const missed = missedDays(runs, now);
  if (missed.length > 0) {
    notes.push(
      html`There was no check on ${missed.map(dayLabel).join(', ')}. People who
      were new then may be missing, or show a later day.`,
    );
  }
  return notes;
}

const head = html`<div class="banref-head">
  <h1>New members</h1>
  <span class="badge info">Leadership only</span>
</div>`;

const intro = (): SafeHtml =>
  html`<p class="muted">
    People the bot first saw in the group in the last ${NEW_MEMBER_DAYS} days,
    to compare with the <a href="${banListUrl()}">ban list</a>.
  </p>`;

/** The page's one card, for a list that was read. */
export function newMembersBody(
  view: NewMembersView,
  page: number,
  now: Date,
): SafeHtml {
  const { people, runs } = view;
  if (runs.length === 0 && people.length === 0) {
    return html`<div class="card">
      ${head} ${intro()}
      <p class="note attn">
        No daily check has filled this list yet. This does not mean nobody
        joined. The bot checks once a day, around 10 or 11 am Pacific.
      </p>
    </div>`;
  }
  const flagged = people.filter((p) => p.checks.length > 0);
  const rest = people.filter((p) => p.checks.length === 0);
  const shown = rest.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const notes = runs.length === 0 ? [] : gaps(runs, now);
  // For the list's first 30 days; the runs are kept as long as the people.
  const starts =
    runs.length > 0 && runs[0].day > utcDay(now, NEW_MEMBER_DAYS)
      ? html`<p class="muted">
          This list starts on ${dayLabel(runs[0].day)}. Anyone the bot first saw
          before that day is not on it.
        </p>`
      : '';
  const toCheck = html`<h2>To check (${flagged.length})</h2>
    <p class="muted">A person decides. The bot has taken no action.</p>
    <ul class="nm-checks">
      ${flagged.map(checkCard)}
    </ul>`;
  let list: SafeHtml | '' = '';
  if (rest.length > 0) {
    list = html`<h2>
        ${flagged.length > 0 ? 'Everyone else, newest first' : 'Newest first'}
        (${rest.length})
      </h2>
      ${
        shown.length > 0
          ? html`<ul class="nm-list">
              ${shown.map(personRow)}
            </ul>`
          : html`<p>No more new members.</p>`
      }
      ${
        rest.length > PAGE_SIZE || page > 1
          ? pageNav(
              dashboardPath(DASHBOARD_PATHS.newMembers),
              page,
              rest.length > page * PAGE_SIZE,
            )
          : ''
      }`;
  }
  let top: SafeHtml | '' = '';
  if (people.length === 0) {
    top = html`<p class="note">
      ${notes.length > 0 ? 'Nobody is on this list.' : 'The bot has seen nobody new.'}
      Its last check was on ${dayLabel(runs[runs.length - 1].day)}.
    </p>`;
  } else if (flagged.length === 0) {
    top = html`<p class="note">${NOTHING_CLOSE}</p>`;
  } else if (page === 1) {
    top = toCheck;
  } else {
    top = html`<p>
      <a href="${localUrl(dashboardPath(DASHBOARD_PATHS.newMembers))}"
        >To check (${flagged.length})</a
      >
      is on the first page.
    </p>`;
  }
  return html`<div class="card">
    ${head} ${intro()}
    ${notes.map((note) => html`<p class="note attn">${note}</p>`)} ${starts}
    ${top} ${list}
  </div>`;
}

function unreadable(res: Response): void {
  dashboardPage(res, {
    title: 'New members',
    status: 503,
    body: html`<div class="card">
      ${head} ${intro()}
      <p class="note attn">
        The list of new members can't be read right now. This does not mean
        nobody joined. Try again in a few minutes, or look at the member list on
        Meetup.
      </p>
      <p>
        <a class="button ghost" href="${banListUrl()}"
          >Open the ban list with photos</a
        >
      </p>
    </div>`,
  });
}

/** Refused either way; an outage is not told as a lost role. */
function denied(
  res: Response,
  answer: Exclude<LeadershipAnswer, 'leader'>,
): void {
  const unreachable = answer === 'unreachable';
  dashboardPage(res, {
    title: 'New members',
    status: unreachable ? 503 : 403,
    body: html`<div class="card">
      <h1>New members</h1>
      <p>
        ${
          unreachable
            ? 'Discord could not be reached to check your role. Try again in a minute.'
            : 'Only the 1.5 Leadership Team can see this page.'
        }
      </p>
    </div>`,
  });
}

/** A row number: a Postgres integer. */
const ROW_ID = /^[1-9][0-9]{0,9}$/;
const ROW_ID_MAX = 2_147_483_647;

/** GET /dashboard/members/new and the pictures on it. There is nothing to post. */
export function registerNewMemberRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'now' | 'isLeadership' | 'banWatchOn' | 'newMembers'
  >,
): void {
  // A page can show 50 pictures: they share one live answer for a minute.
  // The page itself asks Discord every time.
  const forPhotos = new LeadershipDisplayCache(() => deps.now().getTime());

  router.get(DASHBOARD_PATHS.newMembers, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // The flag before the role: switched off, the page is not found for
    // everyone, and nothing else is asked.
    if (!deps.newMembers || !(await deps.banWatchOn?.())) {
      notFound(res);
      return;
    }
    // Live, and before any read. A check that fails counts as not leadership.
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer !== 'leader') {
      denied(res, answer);
      return;
    }
    const { newMembers } = deps;
    const now = deps.now();
    const read = await loadOptional('New members', () =>
      readNewMembers(newMembers, now),
    );
    if (!read.ok) {
      unreadable(res);
      return;
    }
    dashboardPage(res, {
      title: 'New members',
      body: newMembersBody(read.value, parsePage(req.query.page), now),
    });
  }) as RequestHandler);

  // One stored picture, only of someone on the list now. The type comes from
  // the bytes; anything that is not PNG, JPEG or WebP is the 404 page.
  router.get(DASHBOARD_PATHS.newMemberPhoto, (async (req, res) => {
    const { session } = dashboardLocals(res);
    if (!deps.newMembers || !(await deps.banWatchOn?.())) {
      notFound(res);
      return;
    }
    const answer = await forPhotos.get(session.userId, () =>
      leadershipOf(deps.isLeadership, session.userId),
    );
    if (answer !== 'leader') {
      denied(res, answer);
      return;
    }
    const { id } = req.params;
    if (typeof id !== 'string' || !ROW_ID.test(id) || Number(id) > ROW_ID_MAX) {
      notFound(res);
      return;
    }
    // An abandoned request (a lazy image scrolled past, a closed tab).
    if (req.socket?.destroyed) {
      return;
    }
    const { newMembers } = deps;
    const since = utcDay(deps.now(), NEW_MEMBER_DAYS);
    const loaded = await load(res, 'The photo', async () => {
      const store = await newMembers.store();
      const memberId = await store.listedMemberId(Number(id), since);
      return memberId === undefined ? undefined : newMembers.photo(memberId);
    });
    if (!loaded.ok) {
      return;
    }
    const bytes = loaded.value;
    const type = Buffer.isBuffer(bytes) ? sniffImageType(bytes) : undefined;
    if (!Buffer.isBuffer(bytes) || type === undefined) {
      notFound(res);
      return;
    }
    // As the ban photo route.
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(bytes);
  }) as RequestHandler);
}
