/**
 * Renders real pages with the fixtures, in Node. Loaded by the dev server
 * (pageServer.ts) for each request, so an edit under src/ shows on reload.
 * Every page goes through the app's own layout and stylesheet; nothing here
 * copies markup.
 */
import { createHash } from 'node:crypto';

import { homeCheckins } from '../src/lib/checkin/entry.js';
import { pacificDay } from '../src/lib/hosts/hostEvents.js';
import { html, localUrl, staticRaw } from '../src/web/html.js';
import { checkinBody } from '../src/web/host/checkinPage.js';
import { isCheckinPage } from '../src/web/host/checkinReturn.js';
import { cohostHome } from '../src/web/host/cohostHome.js';
import {
  hostErrorPage,
  hostLayout,
  hostLoginPage,
} from '../src/web/host/hostLayout.js';
import { homeBody } from '../src/web/host/hostPages.js';
import { leaderStepPage } from '../src/web/host/leaderSignIn.js';
import {
  CHECKIN_SCRIPTS,
  HISTORY_SCRIPT,
} from '../src/web/host/hostScripts.js';
import { wrappedBody, yearList } from '../src/web/host/wrappedPage.js';
import { STYLE } from '../src/web/pages.js';

import { CHECKIN_EVENT, checkinCase, drawnPhoto } from './fixtures/checkin.js';
import { checkinEntry } from './fixtures/checkinEntry.js';
import { HOME_CASES, HOME_NOW } from './fixtures/home.js';
import { LEADERBOARD_SELF } from './fixtures/leaderboard.js';
import { DRAWN_PICTURES } from './fixtures/pictures.js';
import {
  WRAPPED,
  WRAPPED_EVENTS,
  WRAPPED_NAMES,
  WRAPPED_NOW,
} from './fixtures/wrapped.js';
import {
  FETCHES,
  LinkTargets,
  STORY_LINKS,
  ANY_QUERY,
  previewScript,
  rewriteLinks,
  Who,
} from './links.js';
import { routeFile, routePage } from './routes.js';
import { StaffData, notOnLine, staffPage } from './staffRoutes.js';

/** Any value: the previews allow each script by its hash (contentPolicy), not by this. */
const nonce = 'storybook';
const DAY_MS = 86_400_000;

type Query = Record<string, string | undefined>;

async function home(q: Query): Promise<string> {
  const c = HOME_CASES[q.case ?? 'busy'] ?? HOME_CASES.busy;
  const today = c.today ?? '2026-12-01';
  const now = c.now ?? (c.today ? new Date(`${c.today}T18:00:00Z`) : HOME_NOW);
  const username = c.name ?? 'Dee Sample';
  const session = {
    userId: '4242',
    username,
    csrfToken: 'x',
    role: 'host',
    tier: 'host',
    via: c.via ?? 'discord',
    // Made up, and too short to be a real Discord id.
    discordUserId: c.linked === false ? null : '1001',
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
  const checkin = c.checkin
    ? await homeCheckins(
        checkinEntry([...c.events, ...c.checkin.ended] as never, now),
        { meetupMemberId: '4242', leadership: false },
      )
    : undefined;
  const body = homeBody(
    session as never,
    c.events as never,
    calendar as never,
    today,
    [],
    { announcements: announcements as never, now, cohost, checkin },
  );
  const page = hostLayout({
    title: 'Home',
    nonce,
    user: { username, csrfToken: 'x', role: 'host' },
    current: 'home',
    showPath: true,
    showCheckin: checkin !== undefined,
    homeCount: cohost?.needs.length ?? 0,
    body,
  });
  return Object.entries(DRAWN_PICTURES).reduce(
    (text, [address, picture]) => text.split(address).join(picture),
    page,
  );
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

/**
 * The real leaderboard routes, seen by a host far down the made-up list:
 * this month, the hall of fame (`view=all`) and its full list (`hosts=all`).
 */
const leaderboard = (q: Query): Promise<string> => {
  const query = new URLSearchParams();
  if (q.view === 'all') {
    query.set('view', 'all');
    if (q.hosts === 'all') {
      query.set('hosts', 'all');
    }
  }
  const text = query.toString();
  return routePage(
    `/leaderboard${text ? `?${text}` : ''}`,
    { who: 'ranked' },
    '/leaderboard',
  );
};

/** What the hall of fame's fold asks the site for: one batch of rows alone. */
const allhosts = (q: Query): Promise<string> =>
  routePage(
    `/leaderboard/hosts${q.from ? `?from=${encodeURIComponent(q.from)}` : ''}`,
    { who: 'ranked' },
    '/leaderboard',
  );

const profile = (): Promise<string> =>
  routePage(`/hosts/${LEADERBOARD_SELF}`, { who: 'ranked' }, '/leaderboard');

/**
 * The sign-in page as it is today; `next` is where the sign-in should end.
 * `refused`: the page for an account the host site does not let in.
 */
const signin = (q: Query): string =>
  q.refused === '1'
    ? hostErrorPage(403, nonce)
    : q.step === 'discord'
      ? leaderStepPage(
          nonce,
          localUrl('/host/auth/discord/start'),
          '/host/events/900/checkin',
        )
      : hostLoginPage(
          nonce,
          q.notice || undefined,
          q.next || undefined,
          // As with check-in on: off, the words are the usual ones.
          isCheckinPage(q.next ?? ''),
        );

const quiz = async (q: Query): Promise<string> =>
  routePage(q.results === '1' ? '/path/quiz/results' : '/path/quiz', q);

const request = async (q: Query): Promise<string> =>
  routePage(`/path/cohost/request?id=${encodeURIComponent(q.id ?? '1')}`, q);

/**
 * Host check-in. The page asks its own route for each photo; a preview has
 * no such route, so every photo address is swapped for a drawn one. The
 * page script runs as it does on the site, but its requests fail here as
 * every page's do (links.ts), so pressing a button shows the real "not
 * saved yet" notice, which the no-signal story starts in.
 */
function checkin(q: Query): string {
  const { view, ctx, offline, asks } = checkinCase(q.case);
  const page = hostLayout({
    title: `Check-in: ${view.title}`,
    nonce,
    user: { username: 'Dee Sample', csrfToken: 'x', role: 'host' },
    showPath: true,
    showCheckin: true,
    body: checkinBody(view, {
      csrfToken: 'x',
      viewerId: '4242',
      via: 'host',
      queueMarker: 'preview',
      ...ctx,
    }),
    script: CHECKIN_SCRIPTS,
  });
  const key = `host-checkin-${CHECKIN_EVENT}-preview`;
  // On the site the list is fetched again when the page comes to the front.
  // Here that could only fail and say so over every story, so those two
  // events stop before the page script hears them.
  const still =
    'function stop(e){e.stopImmediatePropagation();}' +
    "window.addEventListener('focus',stop);" +
    "document.addEventListener('visibilitychange',stop);";
  const seed = offline
    ? `localStorage.setItem(${JSON.stringify(key)},${JSON.stringify(JSON.stringify({ w: 'preview', q: offline }))});` +
      "Object.defineProperty(navigator,'onLine',{get:function(){return false}});"
    : `localStorage.removeItem(${JSON.stringify(key)});`;
  return page
    .replace(
      /src="\/host\/events\/[0-9]+\/checkin\/photo\/([0-9]+)"/g,
      (_match, memberId: string) => `src="${drawnPhoto(memberId)}"`,
    )
    .replace(
      HEAD,
      (head) =>
        `${head}<script>(function(){${still}try{${seed}}catch(e){}})();</script>`,
    )
    .replace('</body>', (end) =>
      asks
        ? `<script>document.querySelector('#p-${asks}~.ci-fg button').click();</script>${end}`
        : end,
    );
}

const calendar = (q: Query): Promise<string> =>
  routePage(`/calendar${q.view === 'list' ? '?view=list' : ''}`, {});

const history = (q: Query): Promise<string> =>
  routePage(
    `/history${q.type ? `?type=${encodeURIComponent(q.type)}&year=2026` : ''}`,
    { checkin: q.checkin },
  );

const path = (q: Query): Promise<string> => routePage('/path', q);
const guide = (q: Query): Promise<string> => routePage('/path/guide', q);
const cohost = (q: Query): Promise<string> => routePage('/path/cohost', q);
const create = (): Promise<string> => routePage('/create', {});
const eventrequest = (q: Query): Promise<string> =>
  routePage(`/requests/${encodeURIComponent(q.id ?? '31')}`, {});
/** Home for someone who has not hosted yet. */
const member = (q: Query): Promise<string> =>
  routePage('', { who: 'volunteer', checkin: q.checkin });

/** The Check-in reminders page: `reminders` is on, off or unlinked. */
const reminders = (q: Query): Promise<string> =>
  routePage(
    `/checkin-reminders${q.saved ? `?saved=${q.saved}${q.choice ? `&choice=${q.choice}` : ''}` : ''}`,
    {
      reminders: 'on',
      ...q,
    },
  );

/** One page of the staff dashboard, from its own router (staffRoutes.ts). */
const staff = (q: Query): Promise<string> =>
  staffPage(q.show ?? 'home', staffWho(q), (q.data ?? 'usual') as StaffData);
const staffWho = (q: Query) =>
  q.who === 'moderator' ? 'moderator' : 'leadership';

/** The Wrapped page's own body and script, around a made-up year. */
function wrapped(): string {
  const session = {
    userId: '4242',
    username: 'Dee Sample',
    csrfToken: 'x',
    role: 'host',
    tier: 'host',
    via: 'discord',
    discordUserId: '1001',
    staffRoles: [],
  };
  return hostLayout({
    title: 'Wrapped 2026',
    nonce,
    user: session as never,
    current: 'wrapped',
    showPath: true,
    body: wrappedBody({
      session: session as never,
      wrapped: WRAPPED as never,
      years: yearList(2026, WRAPPED as never),
      displayNames: WRAPPED_NAMES,
      heat: { events: WRAPPED_EVENTS, today: pacificDay(WRAPPED_NOW) },
    }),
    script: HISTORY_SCRIPT,
  });
}

/**
 * Where a link with no story lands, and every form: what it was (read from
 * the address's fragment in the browser, shown as text) and a way back.
 */
function note(): string {
  return hostLayout({
    title: 'Not in the previews',
    nonce,
    body: html`<div class="card">
      <h1 data-note-title>This page is not in the previews yet</h1>
      <p data-note-what>
        That link goes to a page of the real site that has no preview.
      </p>
      <p><code data-note-path></code></p>
      <p class="muted">
        Everything in the previews is made up: no real members or events, and
        nothing is saved or sent.
      </p>
      <div class="actions">
        <button type="button" data-note-back>Back</button>
        <a class="button" href="/host">Home preview</a>
      </div>
    </div>`,
    script: NOTE_SCRIPT,
  });
}

const NOTE_SCRIPT = staticRaw`(function(){var q=new URLSearchParams(location.hash.slice(1)),kind=q.get('kind'),path=q.get('path')||'';
var title=document.querySelector('[data-note-title]'),what=document.querySelector('[data-note-what]'),code=document.querySelector('[data-note-path]'),back=document.querySelector('[data-note-back]');
if(kind==='form'){title.textContent='Forms do nothing in the previews';what.textContent='On the real site this form would be sent. Here nothing is saved or sent.';}
if(kind==='out'){title.textContent='This link leaves the site';what.textContent='On the real site it opens another website. The previews use made-up addresses, so it goes nowhere here.';}
code.textContent=path;if(!path){code.parentNode.hidden=true;}
back.addEventListener('click',function(){history.back();});
if(history.length<2){back.hidden=true;}})();`;

const PAGES: Record<string, (q: Query) => string | Promise<string>> = {
  checkin,
  home,
  member,
  shell,
  calendar,
  history,
  reminders,
  leaderboard,
  allhosts,
  profile,
  signin,
  path,
  guide,
  quiz,
  cohost,
  request,
  create,
  eventrequest,
  wrapped,
  staff,
  note,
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

/**
 * The line across the top of every preview: nobody should take it for the
 * site. On a staff page the body is a grid from 800px up (the side menu), so
 * each line needs a row of its own there, across the whole width.
 */
const BANNER_STYLE =
  '<style>[data-preview-banner],[data-preview-off]{margin:0;padding:4px 12px;font:12px/1.4 system-ui,sans-serif;' +
  'background:#fff3c4;color:#3a2f00;text-align:center}[data-preview-off]{font-weight:600}' +
  '@media screen and (min-width:800px){' +
  'body.has-side>:is([data-preview-banner],[data-preview-off]){grid-column:1/-1}' +
  'body.has-side:has(>[data-preview-banner]){grid-template-rows:auto auto 1fr}' +
  'body.has-side:has(>[data-preview-off]){grid-template-rows:auto auto auto 1fr}}</style>';

/** `built` is when and from which commit, so an old copy shows its age. */
function banner(built: string | undefined): string {
  const stamp =
    built === undefined
      ? ''
      : ` <span data-preview-built>Built ${built.replace(/[^A-Za-z0-9 .:+-]/g, '')}.</span>`;
  return (
    '<p data-preview-banner>Preview with made-up data: ' +
    `no real members or events, and nothing here is saved or sent.${stamp}</p>`
  );
}

/**
 * The map's real tiles come from OpenStreetMap. A preview asks nobody
 * outside itself for anything, so its map gets one empty picture, written
 * into the page, for every tile: the squares still draw, on nothing.
 */
const MAP_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const NO_TILE =
  'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

/** Where the previews' own lines go: the top of the head, after the charset line. */
const HEAD = /<head>(\s*<meta charset="[^"]*">)?/;

const sha256 = (text: string) =>
  `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/**
 * The page's own content security policy, as a `<meta>` (a folder of plain
 * files sends no headers): scripts and styles only from the previews' own
 * files or written in this very page (each allowed by its hash), pictures
 * from the previews or written into the page, requests only to the
 * previews' own address, and no form is ever sent anywhere. So a script
 * cannot reach another site by any road (fetch, XMLHttpRequest, sendBeacon,
 * a picture, a form it makes itself), whatever the click and fetch handlers
 * in links.ts let through.
 */
export function contentPolicy(page: string): string {
  const inline = (tag: string) =>
    [
      ...page.matchAll(
        new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'g'),
      ),
    ]
      .filter((m) => !/\ssrc=/.test(m[1]))
      .map((m) => sha256(m[2]));
  const list = (hashes: string[]) => [...new Set(hashes)].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' ${list(inline('script'))}`.trim(),
    `style-src 'self' ${list(inline('style'))}`.trim(),
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
}

/**
 * How one copy of the previews links its own files. The dev server renders
 * pages on request under /page/ and serves the app's files at their real
 * addresses; the built copy is plain files under any folder, so everything
 * is relative (prerender.ts).
 */
export interface Site {
  /** The page of a story, from another page; undefined when not known. */
  storyHref: (id: string) => string | undefined;
  /** A page by name and choices, from another page. */
  pageHref: (name: string, query: Record<string, string>) => string;
  /** The app's own file (`/assets/site.<hash>.css`, `/host/assets/leaflet.js`), from a page. */
  assetHref: (address: string) => string;
  /** From a page to the folder all pages are under. */
  root: string;
  /** When this copy was built and from which commit ("2026-12-23 18:05 UTC from 4e5be82"); not in the dev server. */
  built?: string;
}

const DEV_SITE: Site = {
  storyHref: () => undefined,
  pageHref: (name, query) => {
    const text = new URLSearchParams(query).toString();
    return `${name}${text ? `?${text}` : ''}`;
  },
  assetHref: (address) => address,
  root: './',
};

/** Fragments a page script asks for: sent as they are, no shell around them. */
const FRAGMENTS = new Set(Object.values(FETCHES).map((f) => f.page));

/** The app's own stylesheet or map file, as the app would send it. */
export async function assetFile(asked: string): Promise<Buffer> {
  const [address] = asked.split('?');
  if (/^\/assets\/site\.[0-9a-f]{16}\.css$/.test(address)) {
    return Buffer.from(STYLE.value);
  }
  if (/^\/host\/assets\/[a-z.]+$/.test(address)) {
    return routeFile(address.replace(/^\/host/, ''), {});
  }
  throw new Error(`no such file in the previews: ${address}`);
}

/** Whose links the page has. */
function viewer(name: string, q: Query): Who {
  if (name === 'staff') {
    return staffWho(q);
  }
  return q.who === 'volunteer' || q.who === 'member' || name === 'member'
    ? 'member'
    : 'host';
}

export async function renderPage(
  name: string,
  q: Query,
  site: Site = DEV_SITE,
): Promise<string> {
  const make = PAGES[name];
  if (!make) {
    throw new Error(`no such page: ${name}`);
  }
  // A page that answers a form gives itself the address it stands for. That
  // is one on the real site: here its links would then lead nowhere.
  const text = (await make(q)).replace(
    /<script\b[^>]*\sdata-address="[^>]*>[\s\S]*?<\/script>/g,
    '',
  );
  const who = viewer(name, q);
  const noteHref = site.pageHref('note', {});
  const to: LinkTargets = { who, storyHref: site.storyHref, noteHref };
  if (FRAGMENTS.has(name)) {
    // Rows a page script puts into a page that has the script already.
    return rewriteLinks(text, to);
  }
  const script = previewScript({
    links: Object.fromEntries(
      Object.entries(STORY_LINKS[who]).map(([address, id]) => [
        address,
        [id, site.storyHref(id) ?? ''],
      ]),
    ),
    any: ANY_QUERY,
    note: noteHref,
    fetches: Object.fromEntries(
      Object.entries(FETCHES).map(([address, f]) => [
        address,
        site.pageHref(f.page, f.query),
      ]),
    ),
    root: site.root,
  });
  const off = name === 'staff' ? notOnLine(q.show ?? 'home') : undefined;
  const page = rewriteLinks(text, to)
    .replace(
      /(<link\b[^>]*\shref="|<script\b[^>]*\ssrc=")(\/[^"]+)"/g,
      (_whole, before: string, address: string) =>
        `${before}${site.assetHref(address)}"`,
    )
    .split(MAP_TILES)
    .join(NO_TILE)
    .replace(
      HEAD,
      (head) => `${head}${BANNER_STYLE}${SEED}<script>${script}</script>`,
    )
    .replace(
      /<body[^>]*>/,
      (body) =>
        `${body}${banner(site.built)}${off ? `<p data-preview-off>${off}</p>` : ''}`,
    );
  // After everything else: the policy names each script as it finally is.
  // Before every script, and after the charset line if the page starts
  // with one (that line has to stay near the top).
  const policy = `<meta http-equiv="Content-Security-Policy" content="${contentPolicy(page)}">`;
  return page.replace(HEAD, (head) => `${head}${policy}`);
}
