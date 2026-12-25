/**
 * Photo checks, for leadership: marking the people they already know, so
 * hosts are not asked to compare them with their Meetup photo at the door.
 *
 * 1.5 Leadership Team only, checked live on every request, photos and undo
 * included, before anything is read. Behind `photo-checks`: while it is Off
 * every route answers as an unknown path does.
 *
 * Boxes start ticked, so what a save may hold is decided here and in the
 * store, never by the page: only people whose photo was sent to this leader
 * (SeenPhotos), at most one page of them, all or nobody. Software never
 * judges a photo. It shows it and records what a person decided.
 *
 * No name or member id goes into a log line, the moderation log or one of
 * our addresses.
 */
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { PUBLIC_APP_ORIGIN } from '../../constants.js';
import { LogEntry } from '../../lib/helpers/discordLogger.js';
import { ThumbType, sniffImageType } from '../../lib/helpers/imageBytes.js';
import {
  KNOWN_PEOPLE_PAGE,
  KnownPeopleStore,
  MembersInGroup,
  ShownPerson,
  knownPeopleCounts,
  knownPeoplePage,
  samePeopleAgain,
  saveKnownPeople,
} from '../../lib/photoBackfill/service.js';
import { SeenPhotos, photoPrint } from '../../lib/photoBackfill/seenPhotos.js';
import { Unticked } from '../../lib/photoBackfill/unticked.js';
import {
  PersonFacts,
  RefusedPerson,
  SavedBatch,
  SavedPerson,
  UndoOutcome,
} from '../../lib/photoBackfill/types.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { postWithoutWaiting } from '../../lib/workspace/service.js';
import { withDeadline } from '../../util/deadline.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import { HOST_BASE } from '../host/hostSession.js';
import { memberLink } from '../links.js';
import {
  dashboardPage,
  loadOptional,
  notFound,
  pacificDate,
  pacificDateTime,
  parseRowId,
} from '../pageKit.js';
import { PAGE_SIZE, pageNav, parsePage } from '../paging.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { loadStaffNames, staffLink } from '../staffNames.js';
import { foldName } from './banReference.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { LeadershipAnswer, leadershipOf } from './workspaceActions.js';

const logger = new Logger({ name: 'dashboard' });

const TITLE = 'Photo checks';
/** Twelve pages of photos a minute for one leader. */
export const PHOTO_VIEWS_PER_MINUTE = 12 * KNOWN_PEOPLE_PAGE;
/** Asking Meetup, then saving, each at most this long (Heroku stops at 30 s). */
export const SAVE_STEP_DEADLINE_MS = 10_000;

export interface PhotoCheckStore extends KnownPeopleStore {
  savedBatches(input: { offset: number; limit: number }): Promise<SavedBatch[]>;
  savedBatch(
    batchId: number,
  ): Promise<{ batch: SavedBatch; people: SavedPerson[] } | undefined>;
  undoSave(input: {
    batchId: number;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome>;
  undoPerson(input: {
    batchId: number;
    memberId: string;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome>;
}

/** On DashboardPageDeps. Without it the page is not there. */
export interface PhotoCheckDeps {
  photoChecks?: {
    /** Whether `photo-checks` is not Off. Never rejects. */
    on: () => Promise<boolean>;
    store(): Promise<PhotoCheckStore>;
    /** Rejects when Meetup cannot say, never a partial answer. */
    membersInGroup: MembersInGroup;
    /** One member's stored Meetup photo. */
    photo(memberId: string): Promise<Buffer | undefined>;
    /** The moderation log: an embed, no pings. */
    moderationLog(entry: LogEntry): Promise<unknown>;
  };
}

type Checks = NonNullable<PhotoCheckDeps['photoChecks']>;

const startPath = () => dashboardPath(DASHBOARD_PATHS.photoChecks);
const peoplePath = () => dashboardPath(DASHBOARD_PATHS.photoChecksPeople);
/**
 * `kept`: on the way from a save that was refused. Whoever was unticked
 * then stays so, and nobody is ticked when that is not known any more.
 */
const peopleLink = (
  skip: number,
  how: { ticks?: 'none'; kept?: boolean } = {},
): SafeUrl =>
  pageLink(peoplePath(), {
    skip: skip > 0 ? String(skip) : undefined,
    ticks: how.ticks,
    kept: how.kept ? '1' : undefined,
  });
const savePath = (id: number) =>
  `${startPath()}/saves/${parseRowId(String(id)) ?? 0}`;

function people(n: number): string {
  return n === 1 ? '1 person' : `${n} people`;
}

/** A whole number from the address or a form, 0 when it is anything else. */
function numberOf(value: unknown): number {
  return typeof value === 'string' && /^[0-9]{1,6}$/.test(value)
    ? Number(value)
    : 0;
}

/** Every value sent under a name: a form sends one as text, more as a list. */
function values(body: unknown, name: string): string[] {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return (Array.isArray(value) ? value : [value]).filter(
    (one): one is string => typeof one === 'string',
  );
}

/** "member id.photo token", as each row's fields carry it, in the body only. */
const TICK = /^([1-9][0-9]{0,19})\.([A-Za-z0-9_-]{22})?$/;
const tickOf = (value: string) => {
  const match = TICK.exec(value);
  return match ? [{ memberId: match[1], token: match[2] ?? '' }] : [];
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/** A note and nothing else, for when the page itself cannot be drawn. */
function only(
  res: Response,
  status: number,
  note: SafeHtml | string,
  again?: SafeUrl,
): void {
  dashboardPage(res, {
    title: TITLE,
    status,
    body: html`<div class="card">
      <h1>${TITLE}</h1>
      <p class="note">${note}</p>
      ${again ? html`<p><a href="${again}">Try again</a></p>` : ''}
    </div>`,
  });
}

const backLink = () =>
  html`<p><a href="${localUrl(startPath())}">Back to Photo checks</a></p>`;

const intro = html`<p>
  At check-in, hosts compare each person with their Meetup photo once. Mark the
  people you already know, and hosts won't be asked about them.
</p>`;

const linkFirst = html`<p class="note">
  Link your Meetup account first, so we can record who marked each person. Sign
  in to the <a href="${localUrl(HOST_BASE)}">Host dashboard</a> with Meetup and
  link your Discord account there. Then come back here.
</p>`;

const nameOf = (person: { name: string | null }) =>
  person.name?.trim() || 'No name on file';

function undoForm(input: {
  batchId: number;
  csrf: string;
  label: string;
  /** One person of the save; the whole save without it. */
  person?: { memberId: string; name: string };
}): SafeHtml {
  return html`<form
    method="post"
    action="${localUrl(`${savePath(input.batchId)}/undo`)}"
  >
    <input type="hidden" name="_csrf" value="${input.csrf}" />
    ${
      input.person
        ? html`<input
              type="hidden"
              name="member"
              value="${input.person.memberId}"
            /><button
              type="submit"
              class="danger"
              aria-label="${`${input.label} ${input.person.name}`}"
            >
              ${input.label}
            </button>`
        : html`<button type="submit" class="danger">${input.label}</button>`
    }
  </form>`;
}

type Names = Readonly<Record<string, string>>;

function byWhom(id: string, viewer: string, names: Names): SafeHtml {
  return id === viewer ? html`you` : staffLink(id, names);
}

/** "3 people marked by ...", its date, and what is left of it. */
function batchHead(batch: SavedBatch, viewer: string, names: Names): SafeHtml {
  return html`<strong
      >${people(batch.people)} marked by
      ${byWhom(batch.savedByDiscord, viewer, names)}</strong
    ><small class="muted">${pacificDateTime(batch.savedAt)} Pacific</small>${
      batch.undone
        ? html`<small class="muted"
            >Undone by ${byWhom(batch.undone.byDiscord, viewer, names)},
            ${pacificDateTime(batch.undone.at)}</small
          >`
        : batch.stillMarked < batch.people
          ? html`<small class="muted"
              >${batch.stillMarked} of them still marked by this save</small
            >`
          : ''
    }`;
}

const leaderIds = (batches: SavedBatch[], persons: SavedPerson[] = []) => [
  ...batches.flatMap((b) => [b.savedByDiscord, b.undone?.byDiscord]),
  ...persons.map((p) => p.undone?.byDiscord),
];

/** Why someone was not marked, after their name. */
function refusal(person: RefusedPerson): string {
  switch (person.reasons[0]) {
    case 'left-group':
      return 'Meetup does not list them in the group any more.';
    case 'not-sure':
      return `a host was not sure about their photo${
        person.notSureAt ? ` on ${pacificDate(person.notSureAt)}` : ''
      }. Talk to that host first.`;
    case 'no-photo':
      return 'they have no Meetup photo any more.';
    case 'photo-changed':
      return 'they have a new Meetup photo since you opened this page. It is below, not ticked.';
    case 'photo-not-seen':
      return 'their photo did not load for you. They are below, not ticked.';
    case 'suspended':
      return 'they are suspended.';
    default:
      return 'they are not on the list any more.';
  }
}

/** Whoever is refused for their photo is shown again, to be looked at. */
const shownAgain = (person: RefusedPerson) =>
  person.reasons[0] === 'photo-changed' ||
  person.reasons[0] === 'photo-not-seen';

function refusedNote(
  refused: readonly RefusedPerson[],
  facts: readonly PersonFacts[],
  ticksLeft: number,
): SafeHtml {
  const byId = new Map(facts.map((person) => [person.memberId, person]));
  // A banned person is never named here.
  const banned = refused.filter((p) => p.reasons[0] === 'banned').length;
  const notSeen = refused.filter((p) => p.reasons[0] === 'photo-not-seen');
  // On a slow connection that can be the whole page: said once.
  const together = notSeen.length > 1 ? notSeen.length : 0;
  const named = refused.filter(
    (p) =>
      p.reasons[0] !== 'banned' &&
      (together === 0 || p.reasons[0] !== 'photo-not-seen'),
  );
  return html`<div class="note attn" role="alert">
    <p><strong>Nothing was saved yet.</strong></p>
    <ul>
      ${named.map((person) => {
        const known = byId.get(person.memberId);
        return html`<li>
          ${memberLink({
            id: person.memberId,
            name: known && !known.banned ? nameOf(known) : 'One person',
          })}:
          ${refusal(person)}
        </li>`;
      })}
      ${
        together > 0
          ? html`<li>
              ${together} photos had not loaded for you. Those people are below,
              not ticked.
            </li>`
          : ''
      }
      ${
        banned > 0
          ? html`<li>
              ${people(banned)} can't be marked, because they are on the Banned
              list.
            </li>`
          : ''
      }
    </ul>
    <p>
      ${
        ticksLeft > 0
          ? `Your other ${ticksLeft === 1 ? 'tick is' : `${ticksLeft} ticks are`} still here. Press the button again to save.`
          : 'No other tick is left on this page.'
      }
    </p>
  </div>`;
}

function photo(person: ShownPerson, token: string): SafeHtml {
  // Not lazy: with scripts off, someone never scrolled to would be refused.
  return html`<img
    class="kp-photo"
    src="${localUrl(`${startPath()}/photo/${token}`)}"
    width="64"
    height="64"
    alt="${`Meetup photo of ${nameOf(person)}`}"
  />`;
}

function personRow(
  person: ShownPerson,
  token: string | undefined,
  ticked: boolean,
): SafeHtml {
  const name = nameOf(person);
  const value = `${person.memberId}.${token ?? ''}`;
  const events = person.events === 1 ? '1 event' : `${person.events} events`;
  const box = ticked
    ? html`<input type="checkbox" name="known" value="${value}" checked />`
    : html`<input type="checkbox" name="known" value="${value}" />`;
  return html`<li data-kp-key="${foldName(name)}">
    ${
      token === undefined
        ? html`<span class="kp-photo" aria-hidden="true">No photo</span>`
        : photo(person, token)
    }
    <span class="kp-who"
      ><strong>${memberLink({ id: person.memberId, name })}</strong
      ><small class="muted"
        >${events}${person.lastEvent ? `, last ${pacificDate(person.lastEvent)}` : ''}</small
      >${
        token === undefined
          ? html`<small class="kp-lost"
              >Their photo can't be shown, so they can't be marked.</small
            >`
          : html`<small class="kp-lost" data-kp-lost role="status" hidden
              >Their photo did not load, so they can't be marked now.</small
            >`
      }</span
    >
    <input type="hidden" name="shown" value="${value}" />${
      token === undefined
        ? ''
        : html`<label class="kp-tick"
            >${box}<span
              >I know them<span class="sr-only">: ${name}</span></span
            ></label
          >`
    }
  </li>`;
}

/**
 * Enter in a tick box presses the first button of its form that is on and
 * drawn, and would save the whole page. So this one comes first, out of
 * sight: the page's script stops it, and without scripts the page comes back
 * with its ticks. (One that is off does not do: Chromium passes over it.)
 */
const ENTER_BUTTON = html`<button
  type="submit"
  name="enter"
  value="1"
  class="sr-only"
  tabindex="-1"
  aria-hidden="true"
></button>`;

const STARTS = {
  all: 'Everyone here starts ticked.',
  'left-out': 'People you left out last time start unticked.',
  'as-before': 'Who you unticked before is still not ticked.',
} as const;

const UNTICK_WORDS =
  'Untick anyone you have not met, would not recognize, or whose photo is not them.';
const TICK_WORDS =
  'Tick the people you have met and would recognize, if the photo is them.';

interface MarkingPage {
  people: ShownPerson[];
  skip: number;
  covers: number;
  total?: number;
  gone: number;
  ticked: (memberId: string) => boolean;
  /** What the page says about who starts ticked. */
  starts?: 'all' | 'left-out' | 'as-before';
  /** After a refusal: the links on the page keep who was unticked. */
  kept: boolean;
  /** Nobody started ticked, and the leader did not ask for that. */
  blank: boolean;
  note?: SafeHtml | '';
}

/** GET and POST /dashboard/photo-checks, all of it (Leadership only). */
export function registerPhotoCheckRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'now' | 'isLeadership' | 'viewerMeetupId' | 'staffNames' | 'photoChecks'
  >,
): void {
  const seen = new SeenPhotos(() => deps.now().getTime());
  const unticked = new Unticked(() => deps.now().getTime());
  const photoViews = new FixedWindowLimiter(PHOTO_VIEWS_PER_MINUTE, 60_000);
  /**
   * Checks under way, by leader. A page asks for its photos all at once, and
   * Discord would hold back fifty questions: photos asked for while one is
   * being answered share that answer. Nothing is kept once it is answered.
   */
  const asking = new Map<string, Promise<LeadershipAnswer>>();
  const photoLeadership = (userId: string) => {
    const pending =
      asking.get(userId) ??
      leadershipOf(deps.isLeadership, userId).finally(() =>
        asking.delete(userId),
      );
    asking.set(userId, pending);
    return pending;
  };

  /** The leader asking, or undefined once the refusal is sent. */
  async function admit(
    res: Response,
  ): Promise<{ checks: Checks; userId: string; csrf: string } | undefined> {
    const { session } = dashboardLocals(res);
    const checks = deps.photoChecks;
    if (!checks || !(await checks.on())) {
      notFound(res);
      return undefined;
    }
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer === 'leader') {
      return { checks, userId: session.userId, csrf: session.csrfToken };
    }
    dashboardPage(res, {
      title: TITLE,
      status: answer === 'unreachable' ? 503 : 403,
      body: html`<div class="card">
        <h1>${TITLE}</h1>
        <p>
          ${
            answer === 'unreachable'
              ? 'Discord could not be reached to check your role. Nothing was changed. Try again in a minute.'
              : 'Only the 1.5 Leadership Team can see this page.'
          }
        </p>
      </div>`,
    });
    return undefined;
  }

  const isLinked = async (userId: string) =>
    (await deps.viewerMeetupId?.(userId)) !== undefined;

  /** The marking page. Every photo on it gets a new address of its own. */
  function marking(
    res: Response,
    leader: { userId: string; csrf: string },
    page: MarkingPage,
    status = 200,
  ): void {
    const { skip, covers, total, kept } = page;
    const rows = page.people.map((person) => {
      const token =
        person.photo === null
          ? undefined
          : seen.add(leader.userId, {
              memberId: person.memberId,
              print: person.photo,
            });
      return personRow(
        person,
        token,
        token !== undefined && page.ticked(person.memberId),
      );
    });
    const next = skip + covers;
    const more = total === undefined || next < total;
    const goneLine =
      page.gone > 0
        ? html`<p class="muted">
            ${people(page.gone)} ${page.gone === 1 ? 'is' : 'are'} not shown,
            because Meetup does not list them in the group any more.
          </p>`
        : '';
    const range =
      total !== undefined && covers > 0
        ? html`<p class="muted">
            People ${skip + 1} to ${next} of about ${total}, most events first.
          </p>`
        : '';
    dashboardPage(res, {
      title: 'Who do you know?',
      status,
      script: 'photoChecks',
      address: status === 200 ? undefined : peopleLink(skip, { kept }),
      body: html`<div class="card kp">
        <h1>Who do you know?</h1>
        ${page.note ?? ''}
        ${
          rows.length === 0
            ? html`<p>
                ${
                  covers === 0 && page.note === undefined
                    ? 'You are at the end of the list.'
                    : 'Nobody is left to mark on this page.'
                }
                ${
                  covers === 0 && total !== undefined && total > 0
                    ? html`About ${people(total)} still
                        ${total === 1 ? 'waits' : 'wait'} on it, because nobody
                        has marked them.
                        <a href="${peopleLink(0)}">Start again from the top</a>`
                    : ''
                }
              </p>`
            : html`<p>
                  ${page.starts ? STARTS[page.starts] : ''}
                  ${page.blank ? TICK_WORDS : UNTICK_WORDS} Only people ticked
                  on this page are marked.
                </p>
                ${range}${goneLine}
                <div class="kp-tools">
                  <label data-kp-find hidden
                    >Find a name on this page
                    <input type="search" maxlength="80" autocomplete="off"
                  /></label>
                  <a
                    class="button ghost"
                    data-kp-clear
                    href="${peopleLink(skip, { ticks: 'none' })}"
                    >Untick all</a
                  >
                </div>
                <p class="muted kp-shown" data-kp-shown role="status"></p>
                <form
                  method="post"
                  action="${localUrl(peoplePath())}"
                  autocomplete="off"
                  data-kp
                >
                  ${ENTER_BUTTON}
                  <input type="hidden" name="_csrf" value="${leader.csrf}" />
                  <input type="hidden" name="skip" value="${skip}" />
                  <input type="hidden" name="covers" value="${covers}" />
                  ${
                    page.blank
                      ? html`<input type="hidden" name="blank" value="1" />`
                      : ''
                  }
                  <ul class="kp-list">
                    ${rows}
                  </ul>
                  <div class="kp-foot">
                    <p role="status">
                      <span class="kp-n" data-kp-n></span> of ${rows.length}
                      ticked. <span data-kp-wait>Nothing is saved yet.</span>
                    </p>
                  </div>
                  <p class="kp-save">
                    <button type="submit" data-kp-save>
                      <span
                        >Mark these <span class="kp-n" data-kp-n></span
                      ></span>
                    </button>
                  </p>
                </form>`
        }
        ${rows.length === 0 ? goneLine : ''}
        <nav class="pager" aria-label="Pages">
          ${
            skip > 0
              ? html`<a
                  href="${peopleLink(Math.max(0, skip - KNOWN_PEOPLE_PAGE), { kept })}"
                  >Previous people</a
                >`
              : ''
          }
          ${
            covers > 0 && more
              ? html`<a href="${peopleLink(next, { kept })}"
                  >${rows.length === 0 ? 'Next people' : 'Next people, without saving'}</a
                >`
              : ''
          }
        </nav>
        ${backLink()}
      </div>`,
    });
  }

  router.get(DASHBOARD_PATHS.photoChecks, (async (req, res) => {
    const leader = await admit(res);
    if (!leader) {
      return;
    }
    const { checks, userId, csrf } = leader;
    const page = parsePage(req.query.page);
    const loaded = await loadOptional('photo checks', async () => {
      const store = await checks.store();
      const [linked, counts, batches] = await Promise.all([
        isLinked(userId),
        knownPeopleCounts({ store, now: deps.now() }),
        store.savedBatches({
          offset: (page - 1) * PAGE_SIZE,
          limit: PAGE_SIZE + 1,
        }),
      ]);
      return { linked, counts, batches };
    });
    if (loaded.ok === false) {
      only(
        res,
        503,
        "Photo checks can't be read right now. Try again in a few minutes.",
      );
      return;
    }
    const { linked, counts } = loaded.value;
    const batches = loaded.value.batches.slice(0, PAGE_SIZE);
    const names = await loadStaffNames(deps.staffNames, leaderIds(batches));
    const start = html`<p class="muted">
        ${
          counts.waiting === 0
            ? html`Nobody is on the list right now: everyone who came to an
              event in the last 12 months has been checked or is left off.`
            : html`About ${people(counts.waiting)}
              ${counts.waiting === 1 ? 'is' : 'are'} on the list. They came to
              an event in the last 12 months and nobody has checked their photo
              yet.`
        }
        ${
          counts.noPhoto > 0
            ? html`About ${counts.noPhoto} more came but
              ${counts.noPhoto === 1 ? 'has' : 'have'} no Meetup photo, so they
              are left off.`
            : ''
        }
      </p>
      ${
        counts.waiting === 0
          ? ''
          : html`<p>
                You see 50 people at a time, each with their Meetup photo and
                already ticked. Untick anyone you don't know, then save. You can
                stop and come back: people you saved are off the list.
              </p>
              <p>
                <a class="button" href="${peopleLink(0)}">Start marking</a>
              </p>`
      }`;
    dashboardPage(res, {
      title: TITLE,
      body: html`<div class="card">
          <h1>${TITLE}</h1>
          ${intro}${linked ? start : linkFirst}
        </div>
        ${
          batches.length === 0 && page === 1
            ? ''
            : html`<section class="card" aria-label="Saved before">
                <h2>Saved before</h2>
                <ul class="kp-saves">
                  ${batches.map(
                    (batch) =>
                      html`<li>
                        <div class="kp-who">
                          ${batchHead(batch, userId, names)}
                        </div>
                        <div class="kp-acts">
                          <a
                            class="button ghost"
                            href="${localUrl(savePath(batch.id))}"
                            >See names<span class="sr-only"
                              >, ${pacificDateTime(batch.savedAt)}</span
                            ></a
                          >${
                            batch.undone === null && batch.stillMarked > 0
                              ? undoForm({
                                  batchId: batch.id,
                                  csrf,
                                  label:
                                    batch.stillMarked === 1
                                      ? 'Undo'
                                      : `Undo all ${batch.stillMarked}`,
                                })
                              : ''
                          }
                        </div>
                      </li>`,
                  )}
                </ul>
                ${
                  page > 1 || loaded.value.batches.length > PAGE_SIZE
                    ? pageNav(
                        startPath(),
                        page,
                        loaded.value.batches.length > PAGE_SIZE,
                      )
                    : ''
                }
              </section>`
        }`,
    });
  }) as RequestHandler);

  router.get(DASHBOARD_PATHS.photoChecksPeople, (async (req, res) => {
    const leader = await admit(res);
    if (!leader) {
      return;
    }
    const { checks, userId } = leader;
    const skip = numberOf(req.query.skip);
    const kept = req.query.kept === '1';
    const now = deps.now();
    const loaded = await loadOptional('photo check people', async () => {
      if (!(await isLinked(userId))) {
        return undefined;
      }
      return knownPeoplePage({
        store: await checks.store(),
        membersInGroup: checks.membersInGroup,
        skip,
        now,
      });
    });
    if (loaded.ok === false) {
      only(
        res,
        503,
        "The list can't be shown right now, because we could not read who is in the group. Nothing was changed.",
        peopleLink(skip, {
          ticks: req.query.ticks === 'none' ? 'none' : undefined,
          kept,
        }),
      );
      return;
    }
    if (loaded.value === undefined) {
      dashboardPage(res, {
        title: TITLE,
        body: html`<div class="card">
          <h1>${TITLE}</h1>
          ${intro}${linkFirst}
        </div>`,
      });
      return;
    }
    const { goneIds, cameWithPhoto, eventsRead, ...page } = loaded.value;
    const shownIds = page.people.map((p) => p.memberId);
    const memory = await loadOptional('photo check left out', async () =>
      (await checks.store()).leftOutBy({
        leaderDiscordId: userId,
        memberIds: shownIds,
        now,
      }),
    );
    // Only tidying up: the page does not depend on it. Not when Meetup found
    // nobody of the page: that is more likely a bad answer than all gone.
    if (page.covers === 0 || page.people.length > 0) {
      await loadOptional('photo check left out, old', async () =>
        (await checks.store()).forgetLeftOut({
          goneIds,
          cameWithPhoto,
          eventsRead,
          now,
        }),
      );
    }
    // Not read is not "nobody": then no one is ticked, and the page says so.
    const leftOut = memory.ok === true ? memory.value : undefined;
    const before = unticked.of(userId);
    const notAsked = leftOut === undefined || (kept && before === undefined);
    const nobody = req.query.ticks === 'none' || notAsked;
    const blank =
      notAsked ||
      shownIds.some((id) => before?.has(id) && !unticked.chose(userId, id));
    const ticked = (id: string) =>
      !nobody && before?.has(id) !== true && !leftOut?.has(id);
    const keeps = kept || before !== undefined;
    let starts: MarkingPage['starts'];
    if (shownIds.every(ticked)) {
      starts = 'all';
    } else if (!nobody && leftOut.size > 0) {
      starts = 'left-out';
    } else if (!blank && keeps) {
      starts = 'as-before';
    }
    marking(res, leader, {
      ...page,
      gone: goneIds.length,
      ticked,
      starts,
      kept: keeps,
      blank,
      note: leftOut
        ? undefined
        : html`<p class="note attn" role="alert">
            We could not look up who you left out before, so nobody is ticked.
          </p>`,
    });
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.photoChecksPeople, (async (req, res) => {
    const leader = await admit(res);
    if (!leader) {
      return;
    }
    const { checks, userId } = leader;
    const skip = numberOf(values(req.body, 'skip')[0]);
    const covers = Math.min(
      numberOf(values(req.body, 'covers')[0]),
      KNOWN_PEOPLE_PAGE,
    );
    const blank = values(req.body, 'blank').length > 0;
    const sent = values(req.body, 'known');
    const ticks = sent.flatMap(tickOf);
    const rows = values(req.body, 'shown').flatMap(tickOf);
    const shown = [...new Set(rows.map((row) => row.memberId))];
    if (ticks.length !== sent.length || ticks.length > KNOWN_PEOPLE_PAGE) {
      only(
        res,
        400,
        'That form could not be read. Nothing was saved.',
        peopleLink(skip, { kept: true }),
      );
      return;
    }

    /** The same people again with a note, and the ticks that still stand. */
    const again = async (
      status: number,
      note: (left: number, facts: PersonFacts[]) => SafeHtml,
      refused: readonly RefusedPerson[] = [],
    ) => {
      const ticked = new Set(ticks.map((tick) => tick.memberId));
      refused.forEach((person) => ticked.delete(person.memberId));
      unticked.keep(userId, shown, ticked, !blank);
      const loaded = await loadOptional('photo check people', async () => {
        const store = await checks.store();
        const [same, facts] = await Promise.all([
          samePeopleAgain({
            store,
            memberIds: shown,
            without: new Set(
              refused.filter((p) => !shownAgain(p)).map((p) => p.memberId),
            ),
            now: deps.now(),
          }),
          refused.length === 0
            ? []
            : store.peopleById(
                refused.map((p) => p.memberId),
                deps.now(),
              ),
        ]);
        return { same, facts };
      });
      if (loaded.ok === false) {
        only(
          res,
          503,
          'Nothing was saved, and the list cannot be shown again right now.',
          peopleLink(skip, { kept: true }),
        );
        return;
      }
      const { same, facts } = loaded.value;
      const left = same.filter(
        (p) => p.photo !== null && ticked.has(p.memberId),
      ).length;
      // Who left the group is still on our own list, which cannot know it.
      const stillListed = refused.filter((person) =>
        person.reasons.every((reason) => reason === 'left-group'),
      ).length;
      const offTheList = shown.length - same.length - stillListed;
      marking(
        res,
        leader,
        {
          people: same,
          skip,
          covers: Math.max(0, covers - offTheList),
          gone: 0,
          kept: true,
          blank,
          ticked: (memberId) => ticked.has(memberId),
          note: note(left, facts),
        },
        status,
      );
    };
    const plain =
      (text: string, whenTicked = '') =>
      (left: number) =>
        html`<p class="note attn" role="alert">
          <strong>Nothing was saved.</strong> ${text}
          ${left > 0 ? whenTicked : ''}
        </p>`;

    if (values(req.body, 'enter').length > 0) {
      await again(422, plain('', 'Press the button to save.'));
      return;
    }
    if (ticks.length === 0) {
      await again(422, plain('Nobody is ticked.'));
      return;
    }
    if (ticks.some((tick) => seen.find(userId, tick.token) === undefined)) {
      // We cannot say what was shown, or it was saved or taken back since.
      await again(
        409,
        plain(
          'This page is out of date. It was saved already, a save was undone, it ' +
            'was open for too long, or the site restarted.',
          'The photos and your ticks are here again. Look them over and press the ' +
            'button again.',
        ),
      );
      return;
    }
    let inGroup: ReadonlySet<string>;
    try {
      inGroup = await withDeadline(SAVE_STEP_DEADLINE_MS, () =>
        checks.membersInGroup([...new Set(ticks.map((t) => t.memberId))]),
      );
    } catch (error: unknown) {
      logger.warn(`Photo check group read failed: ${errorName(error)}`);
      await again(
        503,
        plain(
          'We could not read who is in the group on Meetup. Your ticks are still here. Try again in a minute.',
        ),
      );
      return;
    }
    // Only who this leader was really shown: someone whose photo did not load
    // is unticked too, and nobody chose that. Where nobody started ticked,
    // only who this leader unticked themselves before.
    const known = new Set(ticks.map((tick) => tick.memberId));
    const leftOut = [...seen.seen(userId, rows).keys()].filter(
      (id) => !known.has(id) && (!blank || unticked.chose(userId, id)),
    );
    let outcome: Awaited<ReturnType<typeof saveKnownPeople>>;
    try {
      outcome = await withDeadline(SAVE_STEP_DEADLINE_MS, async () => {
        const done = await saveKnownPeople({
          store: await checks.store(),
          membersInGroup: async () => inGroup,
          leaderDiscordId: userId,
          memberIds: ticks.map((tick) => tick.memberId),
          leftOut,
          seenPhotos: seen.seen(userId, ticks),
          now: deps.now(),
        });
        if (done.kind === 'saved') {
          // In here, so it also runs for a save that ends after the page
          // stopped waiting for it.
          seen.end(
            userId,
            [...rows, ...ticks].map((row) => row.token),
          );
          unticked.saved(userId, shown);
          const link = `${PUBLIC_APP_ORIGIN}${savePath(done.batchId)}`;
          postWithoutWaiting(checks, {
            title: 'Photo checks: people marked as known',
            description: `<@${userId}> marked ${people(done.marked.length)} as photo-checked.\n${link}`,
          });
        }
        return done;
      });
    } catch (error: unknown) {
      logger.warn(`Photo check save failed: ${errorName(error)}`);
      unticked.keep(userId, shown, known, !blank);
      // A save past its time may still go through.
      only(
        res,
        503,
        html`We could not tell whether that was saved. Look under "Saved before"
          on <a href="${localUrl(startPath())}">Photo checks</a> before you try
          again. A second save never marks anyone twice.`,
      );
      return;
    }
    if (outcome.kind === 'not-linked') {
      only(res, 409, 'Nothing was saved. Link your Meetup account first.');
      return;
    }
    if (outcome.kind === 'dropped-off') {
      const refused = outcome.people;
      await again(
        409,
        (left, facts) => refusedNote(refused, facts, left),
        refused,
      );
      return;
    }
    const already = outcome.alreadyChecked.length;
    if (outcome.kind === 'nothing-new') {
      await again(
        409,
        plain('Everyone you ticked was photo-checked in the meantime.'),
      );
      return;
    }
    const { batchId, marked } = outcome;
    // Who was saved is off the list, so the next page starts that much earlier.
    const next = Math.max(0, skip + covers - marked.length - already);
    res.redirect(
      303,
      pageLink(savePath(batchId), {
        did: 'saved',
        next: String(next),
        already: already > 0 ? String(already) : undefined,
      }).href,
    );
  }) as RequestHandler);

  router.get(DASHBOARD_PATHS.photoChecksPhoto, (async (req, res) => {
    const { session } = dashboardLocals(res);
    const checks = deps.photoChecks;
    const token = String(req.params.token);
    // One answer for every refusal: nothing here says why. The limit comes
    // after the switch, so that a page that is Off has no limit to show.
    if (!checks || !(await checks.on())) {
      notFound(res);
      return;
    }
    if (!photoViews.take(session.userId)) {
      res.status(429).type('text').send('Too many photos. Wait a minute.');
      return;
    }
    if ((await photoLeadership(session.userId)) !== 'leader') {
      notFound(res);
      return;
    }
    const wanted = seen.find(session.userId, token);
    let bytes: Buffer | undefined;
    let type: ThumbType | undefined;
    if (wanted) {
      try {
        bytes = await checks.photo(wanted.memberId);
        type = bytes ? sniffImageType(bytes) : undefined;
      } catch (error: unknown) {
        logger.warn(`Photo check photo read failed: ${errorName(error)}`);
      }
    }
    // Another photo than when the page was made: the tick beside it was not
    // about this one, so it is not shown there.
    if (!wanted || !bytes || !type || photoPrint(bytes) !== wanted.print) {
      notFound(res);
      return;
    }
    if (req.method === 'GET') {
      res.once('finish', () => seen.markServed(session.userId, token));
    }
    // setHeader, not res.type: nothing here may infer a type.
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(bytes);
  }) as RequestHandler);

  router.get(DASHBOARD_PATHS.photoChecksSave, (async (req, res) => {
    const leader = await admit(res);
    if (!leader) {
      return;
    }
    const { checks, userId, csrf } = leader;
    const batchId = parseRowId(req.params.id);
    const loaded = await loadOptional('photo check save', async () => {
      if (batchId === undefined) {
        return undefined;
      }
      return (await checks.store()).savedBatch(batchId);
    });
    if (loaded.ok === false) {
      only(
        res,
        503,
        "This save can't be read right now. Try again in a few minutes.",
      );
      return;
    }
    if (loaded.value === undefined) {
      notFound(res);
      return;
    }
    const { batch, people: saved } = loaded.value;
    const names = await loadStaffNames(
      deps.staffNames,
      leaderIds([batch], saved),
    );
    const next = numberOf(req.query.next);
    const counts =
      req.query.did === 'saved'
        ? await loadOptional('photo check counts', async () =>
            knownPeopleCounts({ store: await checks.store(), now: deps.now() }),
          )
        : undefined;
    const more = counts?.ok !== true || counts.value.waiting > next;
    dashboardPage(res, {
      title: 'Saved photo checks',
      body: html`<div class="card kp">
          <h1>${TITLE}</h1>
          ${savedNote(req.query, batch, saved)}
          ${
            req.query.did !== 'saved'
              ? ''
              : more
                ? html`<p>
                    <a class="button" href="${peopleLink(next)}"
                      >Show the next people</a
                    >
                  </p>`
                : html`<p>You are at the end of the list.</p>`
          }
          ${backLink()}
        </div>
        <section class="card" aria-label="Saved">
          <h2>Saved</h2>
          <div class="kp-saves">
            <div>
              <div class="kp-who">${batchHead(batch, userId, names)}</div>
              ${
                batch.undone === null && batch.stillMarked > 0
                  ? undoForm({
                      batchId: batch.id,
                      csrf,
                      label:
                        batch.stillMarked === 1
                          ? 'Undo this save'
                          : `Undo all ${batch.stillMarked}`,
                    })
                  : ''
              }
            </div>
          </div>
          <ul class="kp-list">
            ${saved.map((person) => savedRow(person, batch, userId, names, csrf))}
          </ul>
          <p class="muted">
            After an undo, hosts are asked about that person again. A host's own
            check at the door is never taken back here.
          </p>
        </section>`,
    });
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.photoChecksUndo, (async (req, res) => {
    const leader = await admit(res);
    if (!leader) {
      return;
    }
    const { checks, userId } = leader;
    const batchId = parseRowId(req.params.id);
    const member = values(req.body, 'member');
    const one = member.length > 0;
    if (
      batchId === undefined ||
      member.length > 1 ||
      (one && !/^[1-9][0-9]{0,19}$/.test(member[0]))
    ) {
      notFound(res);
      return;
    }
    let outcome: UndoOutcome;
    try {
      outcome = await withDeadline(SAVE_STEP_DEADLINE_MS, async () => {
        const store = await checks.store();
        const input = { batchId, leaderDiscordId: userId, now: deps.now() };
        const done = one
          ? await store.undoPerson({ ...input, memberId: member[0] })
          : await store.undoSave(input);
        if (done.kind === 'undone') {
          // In here for the same reason as after a save.
          seen.endFor(done.removed);
          const kept = done.keptAsHostCheck.length;
          postWithoutWaiting(checks, {
            title: 'Photo checks: undone',
            description: `<@${userId}> took back the mark of ${people(done.removed.length)}.${
              kept > 0
                ? ` ${people(kept)} stayed photo-checked, because a host matched their photo at the door.`
                : ''
            }\n${PUBLIC_APP_ORIGIN}${savePath(batchId)}`,
          });
        }
        return done;
      });
    } catch (error: unknown) {
      logger.warn(`Photo check undo failed: ${errorName(error)}`);
      only(
        res,
        503,
        'We could not tell whether that was undone. Look at the save before you try again.',
        localUrl(savePath(batchId)),
      );
      return;
    }
    if (outcome.kind === 'not-found') {
      notFound(res);
      return;
    }
    res.redirect(
      303,
      pageLink(savePath(batchId), {
        did: outcome.kind === 'undone' ? 'undone' : 'already-undone',
        removed:
          outcome.kind === 'undone'
            ? String(outcome.removed.length)
            : undefined,
        kept:
          outcome.kind === 'undone'
            ? String(outcome.keptAsHostCheck.length)
            : undefined,
      }).href,
    );
  }) as RequestHandler);
}

/** What just happened, from fixed words and counts. */
function savedNote(
  query: Record<string, unknown>,
  batch: SavedBatch,
  saved: SavedPerson[],
): SafeHtml | '' {
  if (query.did === 'saved' && batch.stillMarked === batch.people) {
    const already = numberOf(query.already);
    return html`<p class="note info" role="status">
      <strong
        >${people(batch.people)} ${batch.people === 1 ? 'is' : 'are'} now
        photo-checked.</strong
      >
      Hosts won't be asked about them.
      ${
        already > 0
          ? `${people(already)} you ticked had been photo-checked in the meantime.`
          : ''
      }
    </p>`;
  }
  if (query.did === 'already-undone') {
    return html`<p class="note" role="status">
      That was already undone. Nothing was changed.
    </p>`;
  }
  if (query.did !== 'undone') {
    return '';
  }
  const removed = numberOf(query.removed);
  const kept = Math.min(numberOf(query.kept), saved.length);
  return html`<div class="note info" role="status">
    <p>
      <strong>Undone.</strong>
      ${removed > 0 ? `Hosts will be asked about ${people(removed)} again.` : ''}
    </p>
    ${
      kept > 0
        ? html`<p>
            <strong
              >${people(kept)} ${kept === 1 ? 'is' : 'are'} still
              photo-checked,</strong
            >
            because a host matched their photo at the door after your team
            marked them. That host's check stays.
          </p>`
        : ''
    }
  </div>`;
}

function savedRow(
  person: SavedPerson,
  batch: SavedBatch,
  viewer: string,
  names: Names,
  csrf: string,
): SafeHtml {
  const name = person.nameHidden ? 'Name not shown' : nameOf(person);
  const took = person.undone
    ? html`<small class="muted"
        >Undone by ${byWhom(person.undone.byDiscord, viewer, names)},
        ${pacificDateTime(person.undone.at)}</small
      >`
    : '';
  const now = {
    marked: '',
    undone: '',
    'host-check': html`<small
      >Photo-checked by a host at the door. That stays.</small
    >`,
    'other-save': html`<small>Marked again in another save.</small>`,
    'not-sure': html`<small class="kp-lost"
      >A host was not sure about their photo after this save, so hosts are asked
      again. Talk to that host first.</small
    >`,
  }[person.state];
  return html`<li>
    <span class="kp-who"
      ><strong
        >${person.nameHidden ? name : memberLink({ id: person.memberId, name })}</strong
      >${took}${now}</span
    >
    ${
      person.state === 'marked'
        ? undoForm({
            batchId: batch.id,
            csrf,
            label: 'Undo',
            person: { memberId: person.memberId, name },
          })
        : ''
    }
  </li>`;
}
