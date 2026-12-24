/**
 * Renders real pages with the fixtures, in Node. Loaded by the dev server
 * (pageServer.ts) for each request, so an edit under src/ shows on reload.
 * Every page goes through the app's own layout and stylesheet; nothing here
 * copies markup.
 */
import { createLeaderboardLoader } from '../src/lib/leaderboard/leaderboard.js';
import { html } from '../src/web/html.js';
import { checkinBody } from '../src/web/host/checkinPage.js';
import { cohostHome } from '../src/web/host/cohostHome.js';
import { hostLayout, hostLoginPage } from '../src/web/host/hostLayout.js';
import { homeBody } from '../src/web/host/hostPages.js';
import { CHECKIN_SCRIPT } from '../src/web/host/hostScripts.js';
import { lifetimeTable } from '../src/web/host/leaderboardPage.js';
import { STYLE } from '../src/web/pages.js';

import { CHECKIN_EVENT, checkinCase, drawnPhoto } from './fixtures/checkin.js';
import { HOME_CASES, HOME_NOW } from './fixtures/home.js';
import {
  LEADERBOARD_NOW,
  LEADERBOARD_SELF,
  leaderboardEvents,
  leaderboardNames,
} from './fixtures/leaderboard.js';
import { routePage } from './routes.js';

/** Any value: the preview sends no content security policy. */
const nonce = 'storybook';
const DAY_MS = 86_400_000;

export const styleText = (): string => STYLE.value;

type Query = Record<string, string | undefined>;

async function home(q: Query): Promise<string> {
  const c = HOME_CASES[q.case ?? 'busy'] ?? HOME_CASES.busy;
  const today = c.today ?? '2026-12-01';
  const now = c.today ? new Date(`${c.today}T18:00:00Z`) : HOME_NOW;
  const username = c.name ?? 'Dee Sample';
  const session = {
    userId: '4242',
    username,
    csrfToken: 'x',
    role: 'host',
    tier: 'host',
    via: c.via ?? 'discord',
    discordUserId: c.linked === false ? null : '123456789012345678',
    staffRoles: [],
  };
  const store = {
    openings: async (ids: string[]) =>
      new Map(
        c.openings
          .filter((o) => ids.includes(o.eventId))
          .map((o) => [o.eventId, o]),
      ),
    forEvents: async (ids: string[]) =>
      c.requests.filter((r) => ids.includes(r.eventId)),
    forMember: async () => [],
  };
  const deps = {
    store: async () => store,
    upcoming: async () => c.events,
    now: () => now,
    deadlineMs: 500,
  };
  const res = { locals: { session, sid: 's', nonce, showPath: true } };
  const cohost = await cohostHome(
    deps as never,
    res as never,
    c.events as never,
    {},
  );
  const start = new Date(`${today}T12:00:00Z`).getTime();
  const calendar = Array.from({ length: 16 }, (_, i) => ({
    day: new Date(start + i * DAY_MS).toISOString().slice(0, 10),
    events: [],
    busy: (i >= 1 && i <= 5) || i > 9 ? 0 : 1,
  }));
  const announcements = new Map(
    (c.announced ?? []).map((id) => [
      id,
      {
        meetupEventId: id,
        requestedBy: '4242',
        status: 'sent',
        failure: null,
        requestedAt: now,
        completedAt: now,
        dueAt: null,
        confirmation: null,
      },
    ]),
  );
  const body = homeBody(
    session as never,
    c.events as never,
    calendar as never,
    today,
    [],
    { announcements: announcements as never, now, cohost },
  );
  return hostLayout({
    title: 'Home',
    nonce,
    user: { username, csrfToken: 'x', role: 'host' },
    current: 'home',
    showPath: true,
    homeCount: cohost?.needs.length ?? 0,
    body,
  });
}

/** The header, account menu and phone bottom bar around a plain sample page. */
function shell(q: Query): string {
  const signedOut = q.who === 'out';
  const page = hostLayout({
    title: 'Sample page',
    nonce,
    user: signedOut
      ? undefined
      : {
          username: q.name ?? 'Dee Sample',
          csrfToken: 'x',
          role: q.who === 'member' ? 'member' : 'host',
          staffRoles: q.who === 'leader' ? ['leadership'] : [],
        },
    current: (q.current ?? 'home') as never,
    showPath: true,
    body: html`<h1>Sample page</h1>
      <section class="card">
        <h2>A sample card</h2>
        <p>This story is about the header, the account menu and the bar.</p>
      </section>`,
  });
  return q.open === '1'
    ? page.replace(
        /<details class="acct( here)?" data-acct>/,
        '<details class="acct$1" data-acct open>',
      )
    : page;
}

async function leaderboard(q: Query): Promise<string> {
  const events = leaderboardEvents();
  const names = leaderboardNames();
  const run = {
    id: 1,
    trigger: 'job',
    kind: 'incremental',
    startedAt: new Date(LEADERBOARD_NOW.getTime() - 2 * 3_600_000),
    finishedAt: new Date(LEADERBOARD_NOW.getTime() - 3_600_000),
    listedAt: new Date(LEADERBOARD_NOW.getTime() - 2 * 3_600_000),
    eventsListed: 1,
    eventsFetched: 1,
    rsvpsStored: 1,
    failed: 0,
    requests: 1,
    lastError: undefined,
  };
  const medals: unknown[] = [];
  const months = new Set<string>();
  const store = {
    hostedEvents: async () => events,
    hostNames: async () => new Map(Object.entries(names)),
    medals: async () => [...medals],
    awardedMonths: async () => new Set(months),
    award: async (list: { month: string; medals: unknown[] }[]) => {
      list.forEach((entry) => {
        if (!months.has(entry.month)) {
          months.add(entry.month);
          medals.push(...entry.medals);
        }
      });
    },
  };
  const loader = createLeaderboardLoader({
    store: async () => store as never,
    snapshot: async () => ({
      hasFinishedFull: async () => true,
      lastFinishedRun: async () => run as never,
      lastCompleteListing: async () => run.listedAt,
    }),
    now: () => LEADERBOARD_NOW,
  });
  // The first read awards the past months' medals; the second shows them.
  await loader.load();
  const data = await loader.load();
  if (!('ready' in data) || !data.ready) {
    throw new Error('the made-up leaderboard did not load');
  }
  return hostLayout({
    title: 'Leaderboard',
    nonce,
    user: { username: 'Sample Leo A.', csrfToken: 'x', role: 'host' },
    current: 'leaderboard',
    showPath: true,
    body: html`<div class="card">
      <h1>Leaderboard</h1>
      ${lifetimeTable(data, LEADERBOARD_SELF, q.hosts === 'all')}
    </div>`,
  });
}

/** The sign-in page as it is today; `next` is where the sign-in should end. */
const signin = (q: Query): string =>
  hostLoginPage(nonce, q.notice || undefined, q.next || undefined);

const quiz = async (q: Query): Promise<string> => routePage('/path/quiz', q);

const request = async (q: Query): Promise<string> =>
  routePage(`/path/cohost/request?id=${encodeURIComponent(q.id ?? '1')}`, q);

/**
 * Host check-in. The page asks its own route for each photo; a preview has
 * no such route, so every photo address is swapped for a drawn one. The
 * page script runs as it does on the site, but its requests are made to
 * fail here, so pressing a button shows the real "not saved yet" notice,
 * which the no-signal story starts in.
 */
function checkin(q: Query): string {
  const { view, ctx, offline } = checkinCase(q.case);
  const page = hostLayout({
    title: `Check-in: ${view.title}`,
    nonce,
    user: { username: 'Dee Sample', csrfToken: 'x', role: 'host' },
    showPath: true,
    body: checkinBody(view, {
      csrfToken: 'x',
      viewerId: '4242',
      via: 'host',
      queueMarker: 'preview',
      ...ctx,
    }),
    script: CHECKIN_SCRIPT,
  });
  const key = `host-checkin-${CHECKIN_EVENT}`;
  // A preview never talks to the site: every request the page script makes
  // fails, as it does with no signal.
  const seed =
    (offline
      ? `localStorage.setItem(${JSON.stringify(key)},${JSON.stringify(JSON.stringify({ w: 'preview', q: offline }))});` +
        "Object.defineProperty(navigator,'onLine',{get:function(){return false}});"
      : `localStorage.removeItem(${JSON.stringify(key)});`) +
    "window.fetch=function(){return Promise.reject(new TypeError('preview'))};";
  return page
    .replace(
      /src="\/host\/events\/[0-9]+\/checkin\/photo\/([0-9]+)"/g,
      (_match, memberId: string) => `src="${drawnPhoto(memberId)}"`,
    )
    .replace('<head>', `<head><script>try{${seed}}catch(e){}</script>`);
}

const PAGES: Record<string, (q: Query) => string | Promise<string>> = {
  checkin,
  home,
  shell,
  leaderboard,
  signin,
  quiz,
  request,
};

/**
 * Sets the saved theme and style the way a visitor's own choice is stored,
 * from the frame's own address (?theme=dark&palette=potluck), before the
 * page's theme script runs. Read in the browser, not written in here, so one
 * built file serves every theme and style.
 */
const SEED =
  "<script>try{var q=new URLSearchParams(location.search),t=q.get('theme'),p=q.get('palette');" +
  "t==='dark'||t==='light'?localStorage.setItem('dashboard-theme',t):localStorage.removeItem('dashboard-theme');" +
  "['paper','potluck','quiet'].indexOf(p)>=0?localStorage.setItem('dashboard-palette',p):localStorage.removeItem('dashboard-palette')" +
  '}catch(e){}</script>';

export async function renderPage(name: string, q: Query): Promise<string> {
  const page = PAGES[name];
  if (!page) {
    throw new Error(`no such page: ${name}`);
  }
  return (await page(q)).replace('<head>', `<head>${SEED}`);
}
