/** The Check-in reminders page and its line in the account menu. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CheckinReminderDeps,
  askCheckin,
  registerCheckinReminders,
} from '../../../src/web/host/checkinReminders.js';
import { hostPage } from '../../../src/web/host/hostPageKit.js';
import { html } from '../../../src/web/html.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
  signInWithMeetup,
} from './hostHarness.js';

afterEach(closeServers);

const PAGE = '/host/checkin-reminders';
const MEMBER = {
  kind: 'member' as const,
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
};
const down = async () => Promise.reject(new Error('down'));
const never = () => new Promise<never>(() => undefined);

async function setup(
  options: {
    who?: unknown;
    meetup?: boolean;
    stopped?: boolean;
    deps?: Partial<CheckinReminderDeps>;
  } = {},
) {
  const rows = new Map<string, boolean>();
  if (options.stopped !== undefined) {
    rows.set('4242', options.stopped);
  }
  const store = {
    stopped: vi.fn(async (id: string) => rows.get(id) === true),
    choose: vi.fn(async (id: string, stopped: boolean) => {
      rows.set(id, stopped);
    }),
  };
  const decide = vi.fn(async () => true);
  const app = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? HOST),
    pages: (router) => {
      const deps = {
        features: { decide },
        store: async () => store,
        linkedDiscordId: async () => DISCORD_USER.id,
        deadlineMs: 50,
        ...options.deps,
      };
      askCheckin(router, deps);
      registerCheckinReminders(router, deps);
      router.get('/', (_req, res) => {
        hostPage(res, { title: 'Home', current: 'home', body: html`<p>x</p>` });
      });
    },
  });
  const sid = options.meetup
    ? await signInWithMeetup(app.req)
    : await signInWithDiscord(app.req);
  const raw = [...app.cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const get = async (path = PAGE) => {
    const res = await app.req.get(path).set('Cookie', sid);
    const main = res.text.slice(res.text.indexOf('<main'));
    return {
      status: res.status,
      page: res.text,
      main: main.slice(0, main.indexOf('</main>')),
      text: main
        .slice(0, main.indexOf('</main>'))
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    };
  };
  const post = (body: Record<string, string>, csrf = csrfToken) =>
    app.req
      .post(PAGE)
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf, ...body });
  return { rows, store, decide, get, post };
}

const ONLY =
  'This is only for check-in. Messages about your host and co-host requests keep coming.';
const ON =
  'Check-in reminders On One hour before an event you host or co-host starts, ' +
  'we send you a private Discord message with a button to open check-in. ' +
  `Stop these reminders ${ONLY}`;
const OFF =
  'Check-in reminders Off We do not send you a Discord message when check-in opens. ' +
  `Check-in still shows on Home. Turn reminders back on ${ONLY}`;
const UNLINKED =
  'Check-in reminders These reminders come on Discord. ' +
  'Your Meetup account is not linked to Discord yet, so you do not get them. ' +
  'Check-in still shows on Home.';

describe('the Check-in reminders page', () => {
  it.each([
    ['a host', HOST],
    ['a first-time host', MEMBER],
  ])(
    '%s who never chose reads On; stopped, it reads Off',
    async (_who, who) => {
      const on = await (await setup({ who })).get();
      expect([on.status, on.text]).toEqual([200, ON]);
      expect(on.main).toContain('<span class="badge ok">On</span>');
      const off = await (await setup({ who, stopped: true })).get();
      expect([off.status, off.text]).toEqual([200, OFF]);
      expect(off.main).toContain('<span class="badge neutral">Off</span>');
    },
  );

  it('stop, then turn back on: each says what happened, above the state', async () => {
    const t = await setup();
    const stop = await t.post({ choice: 'stop' });
    expect([stop.status, stop.headers.location]).toEqual([
      303,
      `${PAGE}?saved=stopped`,
    ]);
    expect(t.rows.get('4242')).toBe(true);
    const stopped = await t.get(stop.headers.location);
    expect(stopped.text).toBe(
      OFF.replace('reminders Off', 'reminders Reminders stopped. Off'),
    );
    const on = await t.post({ choice: 'on' });
    expect(t.rows.get('4242')).toBe(false);
    expect((await t.get(on.headers.location)).text).toBe(
      ON.replace('reminders On', 'reminders Reminders are back on. On'),
    );
    // An old address does not claim what is no longer so.
    expect((await t.get(`${PAGE}?saved=stopped`)).text).toBe(ON);
  });

  it('opening it changes nothing, whatever the address says', async () => {
    const t = await setup();
    for (const query of ['', '?choice=stop', '?saved=stopped', '?stop=1']) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      await t.get(`${PAGE}${query}`);
    }
    expect(t.store.choose).not.toHaveBeenCalled();
    expect(t.rows.size).toBe(0);
  });

  it('a press without the right token, or without a choice, changes nothing', async () => {
    const t = await setup();
    expect((await t.post({ choice: 'stop' }, 'wrong')).status).toBe(403);
    expect((await t.post({ choice: 'maybe' })).headers.location).toBe(PAGE);
    expect(t.store.choose).not.toHaveBeenCalled();
  });

  it('a save that fails says so and keeps the state as it was', async () => {
    const t = await setup({ stopped: true });
    t.store.choose.mockImplementation(down);
    const res = await t.post({ choice: 'on' });
    const after = await t.get(res.headers.location);
    expect(after.text).toBe(
      OFF.replace(
        'reminders Off',
        'reminders That did not save, so nothing changed. Please try again. Off',
      ),
    );
    expect(after.main).toContain('class="note attn"');
  });

  it('a save that lands after the wait is not called unsaved', async () => {
    const t = await setup();
    t.store.choose.mockImplementation(async (id, stopped) => {
      t.rows.set(id, stopped);
      return never();
    });
    const res = await t.post({ choice: 'stop' });
    expect(res.headers.location).toBe(`${PAGE}?saved=error&choice=stop`);
    expect((await t.get(res.headers.location)).text).toBe(OFF);
  });

  it('an old or made-up address does not claim a failed save', async () => {
    const t = await setup();
    for (const query of [
      'saved=error',
      'saved=error&choice=on',
      'saved=error&choice=maybe',
      'saved=error&choice=stop&choice=stop',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      expect((await t.get(`${PAGE}?${query}`)).text).toBe(ON);
    }
  });

  it('after a failed save, a state that cannot be read claims nothing either way', async () => {
    const t = await setup({ deps: { store: down } });
    const res = await t.post({ choice: 'stop' });
    expect((await t.get(res.headers.location)).text).toBe(
      'Check-in reminders We cannot see your choice right now. Please try again in a few minutes.',
    );
  });

  it('a choice or a link that cannot be read is never shown as On or Off', async () => {
    for (const deps of [
      { store: down },
      { store: never },
      { linkedDiscordId: down },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      const { status, text, main } = await (await setup({ deps })).get();
      expect(status).toBe(503);
      expect(text).toBe(
        'Check-in reminders We cannot see your choice right now. Please try again in a few minutes.',
      );
      expect(main).not.toContain('<form');
    }
  });
});

describe('someone whose Meetup account has no Discord account', () => {
  const linkedDiscordId = async () => undefined;

  it('signed in with Meetup: told so, with the button that links it', async () => {
    const t = await setup({
      who: { ...HOST, discordUserId: undefined },
      meetup: true,
      deps: { linkedDiscordId },
    });
    const { text, main } = await t.get();
    expect(text).toBe(`${UNLINKED} Link your Discord account`);
    expect(main).toMatch(/method="post"\s+action="\/host\/link\/discord"/);
  });

  it('any other sign-in: the words, and no button that would refuse them', async () => {
    for (const meetup of [false, true]) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      const t = await setup({ meetup, deps: { linkedDiscordId } });
      // eslint-disable-next-line no-await-in-loop -- one after another
      const { text, main } = await t.get();
      expect(text).toBe(UNLINKED);
      expect(main).not.toContain('<form');
    }
  });

  it('linked since they signed in: the switch, read live', async () => {
    const t = await setup({
      who: { ...HOST, discordUserId: undefined },
      meetup: true,
      stopped: true,
    });
    expect((await t.get()).text).toBe(OFF);
  });
});

describe('the line in the account menu', () => {
  const LINE =
    /<a class="item" href="\/host\/checkin-reminders"([^>]*)>\s*Check-in reminders\s*<\/a/;

  it.each([
    ['a host', HOST],
    ['a first-time host', MEMBER],
  ])('%s has it on every page, last before Sign out', async (_who, who) => {
    const t = await setup({ who });
    const home = await t.get('/host');
    expect(LINE.exec(home.page)?.[1]).toBe('');
    const items = [...home.page.matchAll(/class="item"[^>]*>\s*([^<]*?)\s*</g)];
    expect(items.map(([, label]) => label).slice(-2)).toEqual([
      'Check-in reminders',
      'Sign out',
    ]);
    // Never on the bar.
    const bar = /<nav class="site"[\s\S]*?<\/nav>/.exec(home.page)?.[0];
    expect(bar).not.toContain('checkin-reminders');
    const own = await t.get();
    expect(LINE.exec(own.page)?.[1]).toContain('aria-current="page"');
    expect(own.page).toMatch(/<details class="acct here"/);
  });

  it('asks the switch once per request, for this person', async () => {
    const t = await setup({
      who: { ...HOST, staffRoles: ['leadership'] },
    });
    t.decide.mockClear();
    await t.get('/host');
    await t.get();
    await t.post({ choice: 'stop' });
    expect(t.decide.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        'check-in',
        { meetupMemberId: '4242', leadership: true },
      ]),
    );
  });

  it('Off for them, or not to be read: no line, no page, no save, nothing asked', async () => {
    for (const who of [HOST, MEMBER]) {
      for (const decide of [async () => false, down, never]) {
        const linkedDiscordId = vi.fn(async () => DISCORD_USER.id);
        // eslint-disable-next-line no-await-in-loop -- one after another
        const t = await setup({
          who,
          deps: { features: { decide }, linkedDiscordId },
        });
        // eslint-disable-next-line no-await-in-loop -- one after another
        const home = await t.get('/host');
        expect(home.status).toBe(200);
        expect(home.page).not.toContain('Check-in reminders');
        // eslint-disable-next-line no-await-in-loop -- one after another
        expect((await t.get()).status).toBe(404);
        // eslint-disable-next-line no-await-in-loop -- one after another
        expect((await t.post({ choice: 'stop' })).status).toBe(404);
        expect(t.store.choose).not.toHaveBeenCalled();
        expect(t.store.stopped).not.toHaveBeenCalled();
        expect(linkedDiscordId).not.toHaveBeenCalled();
      }
    }
  });
});
