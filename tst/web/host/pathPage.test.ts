import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StoredFlag } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { featureService } from '../../../src/lib/features/service.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import { GUEST_HOST_GUIDE_URL, SHORT_LINKS } from '../../../src/constants.js';
import {
  GUIDE_SECTIONS,
  QUIZ_QUESTIONS,
  QUIZ_VERSION,
} from '../../../src/lib/hostingPath/quiz.js';
import { feedbackOf } from '../../../src/lib/hostingPath/progress.js';
import { COMFORTS } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  PATH_STEPS_READY,
  PATH_STEPS_SCRIPT,
  PathPageDeps,
  linkedText,
  pathCard,
  registerPathPages,
} from '../../../src/web/host/pathPage.js';
import { localUrl } from '../../../src/web/html.js';
import { STYLE } from '../../../src/web/pages.js';
import { registerWrappedPage } from '../../../src/web/host/wrappedPage.js';
import {
  DISCORD_USER,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};

const hostWith = (staffRoles?: StaffRole[]): HostResolution => ({
  kind: 'host',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  staffRoles,
});

const down = async (): Promise<never> => {
  throw new Error('db down');
};
const hangs = () => new Promise<never>(() => undefined);

const squash = (text: string) => text.replace(/\s+/g, ' ');
/** A page without what differs on every request: the nonce and the CSRF token. */
const samePage = (text: string) =>
  text
    .replace(/nonce="[^"]+"/g, 'nonce=""')
    .replace(/name="_csrf" value="[^"]+"/g, 'name="_csrf" value=""');
/** The one step marked current, as text; undefined when there is none. */
const currentStep = (text: string) =>
  /<li(?: class="[^"]*")? aria-current="step">([\s\S]*?)<\/li>/
    .exec(text)?.[1]
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

async function setup(
  options: {
    who?: HostResolution;
    enabled?: PathPageDeps['features']['enabled'];
    attended?: number | PathPageDeps['attended'];
    passed?: boolean | (() => Promise<boolean>);
    recordPass?: (id: string, version: number) => Promise<void>;
    openEvents?: () => Promise<number>;
    cohosting?: PathPageDeps['cohosting'];
    feedback?: PathPageDeps['feedback'];
    notes?: PathPageDeps['notes'];
  } = {},
) {
  const { attended = 0, passed = false } = options;
  const enabled = vi.fn(options.enabled ?? (async () => true));
  const recordPass = vi.fn(options.recordPass ?? (async () => undefined));
  const attendedRead = vi.fn(
    typeof attended === 'number' ? async () => attended : attended,
  );
  const deps: PathPageDeps = {
    features: { enabled, forget: vi.fn() },
    attended: attendedRead,
    quiz: async () => ({
      hasPassed: typeof passed === 'boolean' ? async () => passed : passed,
      recordPass,
    }),
    openEvents: options.openEvents ?? (async () => 4),
    cohosting: options.cohosting ?? (async () => []),
    feedback: options.feedback ?? (async () => ({ step: 'none' })),
    notes: options.notes ?? (async () => []),
    deadlineMs: 50,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? MEMBER),
    pages: (router) => {
      registerPathPages(router, deps);
      registerHostPages(router, {
        events: { fetchGroupEvents: async () => [], now: () => new Date() },
        pathCard: (res) => pathCard(deps, res),
      });
      registerWrappedPage(router, {} as never);
    },
  });
  const sid = await signInWithDiscord(req);
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  const raw = [...cache.values.entries()].find(([key]) =>
    key.startsWith('host-session-'),
  )?.[1];
  const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
  const post = (body: Record<string, string | string[]>) =>
    req
      .post('/host/path/quiz')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfToken, ...body });
  return { req, get, post, enabled, recordPass, attendedRead };
}

describe('who sees the path', () => {
  it('flag off: 404, no nav item, no card', async () => {
    const { get, attendedRead } = await setup({ enabled: async () => false });
    expect((await get('/path')).status).toBe(404);
    expect((await get('/path/guide')).status).toBe(404);
    expect((await get('/path/quiz')).status).toBe(404);
    expect((await get('/path/quiz/results')).status).toBe(404);
    const home = await get('');
    expect(home.status).toBe(200);
    expect(home.text).toContain('Your Wrapped');
    expect(home.text).not.toContain('/host/path');
    expect(home.text).not.toContain('Become a host');
    expect(attendedRead).not.toHaveBeenCalled();
  });

  it('its pages all call it "Become a host", never by the old name', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    for (const path of [
      '',
      '/path',
      '/path/guide',
      '/path/quiz',
      '/path/quiz/results',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const page = squash((await get(path)).text);
      expect(page, path).toContain('Become a host');
      expect(page, path).not.toMatch(/hosting path|your path|path to hosting/i);
    }
    for (const path of ['/path/guide', '/path/quiz']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      expect((await get(path)).text, path).toContain(
        '>Back to Become a host</a',
      );
    }
  });

  it('in the audience: the nav item on every page, and the card on Home', async () => {
    const { get, enabled } = await setup();
    const home = await get('');
    expect(home.text).toMatch(
      /<a href="\/host\/path"><svg[^]*?<\/svg>Become a host<\/a>/,
    );
    expect(home.text).toContain('<h2>Become a host</h2>');
    expect(squash(home.text)).toContain('>Go to Become a host</a');
    const path = await get('/path');
    expect(path.text).toContain('<h1>Become a host</h1>');
    expect(path.text).toMatch(/<title>Become a host/);
    expect(path.text).toMatch(
      /<a href="\/host\/path" aria-current="page"\s*><svg[^]*?<\/svg>Become a host<\/a\s*>/,
    );
    expect(enabled).toHaveBeenCalledWith('hosting-path', {
      meetupMemberId: '4242',
      leadership: false,
    });
  });

  it('a leader who is a host can open the path', async () => {
    const { get, enabled } = await setup({
      who: hostWith(['leadership']),
      enabled: async (_key, who) => who.leadership,
      attended: 5,
    });
    const { status, text } = await get('/path');
    expect(status).toBe(200);
    expect(enabled).toHaveBeenCalledWith('hosting-path', {
      meetupMemberId: '4242',
      leadership: true,
    });
    expect(currentStep(text)).toContain('Request your own event');
    expect(text).toContain('Not needed');
    expect(text).toContain('href="/host/create"');
    // They can still read the quiz.
    expect(text).toContain('href="/host/path/quiz"');
  });

  it.each<[string, StaffRole[] | undefined]>([
    ['another staff role', ['moderator']],
    ['roles unknown', undefined],
  ])('%s is not leadership', async (_name, staffRoles) => {
    const { get, enabled } = await setup({
      who: hostWith(staffRoles),
      enabled: async (_key, who) => who.leadership,
    });
    expect((await get('/path')).status).toBe(404);
    expect(enabled.mock.calls[0][1].leadership).toBe(false);
  });
});

describe('the steps', () => {
  it('0 events: attend is current', async () => {
    const { text } = await (await setup({ attended: 0 })).get('/path');
    expect(currentStep(text)).toContain('Attend 3 events');
    expect(currentStep(text)).toContain('0 of 3');
  });

  it('2 of 3 events: attend is current and the quiz is not linked', async () => {
    const { get } = await setup({ attended: 2 });
    for (const path of ['', '/path']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get(path);
      expect(currentStep(text), path).toContain('Attend 3 events');
      expect(currentStep(text), path).toContain('2 of 3');
      expect(currentStep(text), path).toContain('Now');
      expect(text, path).not.toContain('href="/host/path/quiz"');
      expect(text, path).toContain('href="/host/path/guide"');
    }
  });

  it('3 events: the quiz is current and linked', async () => {
    const { get } = await setup({ attended: 3 });
    for (const path of ['', '/path']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get(path);
      expect(currentStep(text), path).toContain('pass the quiz');
      expect(text, path).toContain('href="/host/path/quiz"');
      expect(text, path).toContain('Done');
    }
  });

  it('more than 3 events still reads as 3 events', async () => {
    const { text } = await (await setup({ attended: 12 })).get('/path');
    expect(text).toContain('You attended 3 events.');
    expect(text).not.toMatch(/12 (of|events)/);
  });

  it('the quiz passed: co-hosting is current, with a link to the open events', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { text } = await get('/path');
    expect(currentStep(text)).toContain('Co-host an event');
    expect(currentStep(text)).toContain('Now');
    expect(currentStep(text)).toContain('4 events need a co-host');
    expect(text).toContain('<a href="/host/path/cohost">');
    expect(text).not.toMatch(/coming soon/i);
    expect(text).not.toContain('href="/host/path/quiz"');
  });

  it('one open event, none, and a count that cannot be read', async () => {
    const textWith = async (openEvents: () => Promise<number>) =>
      (await (await setup({ attended: 3, openEvents })).get('/path')).text;
    expect(await textWith(async () => 1)).toContain('1 event needs a co-host');
    const none = await textWith(async () => 0);
    expect(none).toContain('No events need a co-host right now');
    for (const failing of [down, hangs]) {
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      const text = await textWith(failing);
      expect(text).toContain('See events that need a co-host');
      expect(text).not.toContain('No events need');
      expect(text).not.toMatch(/\d+ events? needs? a co-host/);
    }
  });

  it('the current step has aria-current="step", and only that one', async () => {
    const { get } = await setup({ attended: 3 });
    const { text } = await get('/path');
    expect(text.match(/aria-current="step"/g)).toHaveLength(1);
    expect(text.match(/<li[\s>]/g)).toHaveLength(5);
    // On Home's card the small dumpling points at it. It is decoration:
    // aria-current and the "Now" badge carry the meaning.
    const home = (await get('')).text;
    expect(home.match(/aria-current="step"/g)).toHaveLength(1);
    const list = home.slice(
      home.indexOf('<ol class="path-steps">'),
      home.indexOf('</ol>', home.indexOf('<ol class="path-steps">')),
    );
    expect(list.match(/class="dumpling small"/g)).toHaveLength(1);
    expect(home).toMatch(
      /<li aria-current="step">\s*<svg\s+class="dumpling small"/,
    );
    // The page's stepper marks the step with its filled number instead.
    const steps = text.slice(
      text.indexOf('<ol class="stepper"'),
      text.indexOf('</ol>', text.indexOf('<ol class="stepper"')),
    );
    expect(steps.length).toBeGreaterThan(100);
    expect(steps).not.toContain('class="dumpling');
    // On the page the dumpling is by the title, once (Hai's call, D55),
    // and hidden from screen readers.
    expect(text.match(/class="dumpling/g)).toHaveLength(1);
    expect(text).toMatch(
      /<div class="with-dumpling tight">\s*<svg\s+class="dumpling small"[^>]*aria-hidden="true"[\s\S]*?<\/svg>\s*<h1>Become a host<\/h1>/,
    );
  });
});

describe('the steps on the Become a host page', () => {
  /** Each step: its class, whether it is open, and its words as text. */
  const stepper = (text: string) =>
    [
      ...text.matchAll(
        /<li class="([^"]*)"(?: aria-current="step")?>\s*<details( open)?>([\s\S]*?)<\/li>/g,
      ),
    ].map((m) => ({
      state: m[1],
      open: m[2] !== undefined,
      words: m[3]
        .replace(/<\/?bdi>/g, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    }));

  it('is one list of five steps, each a fold, with only the current one open', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { text } = await get('/path');
    const all = stepper(text);
    expect(text.match(/<ol class="stepper">/g)).toHaveLength(1);
    expect(all.map((step) => step.state)).toEqual([
      'st-done',
      'st-done',
      'st-now cur',
      'st-later',
      'st-later',
    ]);
    expect(all.map((step) => step.open)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
    // A tick for a finished step, its number for the others; never read out.
    expect(
      [
        ...text.matchAll(
          /<span class="mk st-[a-z]+" aria-hidden="true"\s*>([^<]*)</g,
        ),
      ].map((m) => m[1]),
    ).toEqual(['✓', '✓', '3', '4', '5']);
    expect(all[2].words).toContain('Step 3 of 5');
  });

  it('says what each step needs, done or not', async () => {
    const early = stepper(
      (await (await setup({ attended: 1 })).get('/path')).text,
    );
    expect(early[0].words).toContain('1 of 3 attended so far.');
    expect(early[0].words).toContain('We count past events');
    expect(early[0].words).toContain(
      'Number looks too low? Tell an Organizer.',
    );
    expect(early[1].words).toContain('Opens after you attend 3 events.');
    expect(early[2].words).toContain('Opens after you pass the quiz.');
    expect(early[3].words).toContain(
      'After you co-host, we ask your host how it went.',
    );
    expect(early[4].words).toContain('Opens after you co-host an event.');

    const quiz = await (await setup({ attended: 3 })).get('/path');
    const atQuiz = stepper(quiz.text);
    expect(atQuiz[0].words).toContain('You attended 3 events.');
    expect(atQuiz[0].words).not.toContain('We count past events');
    expect(atQuiz[1].words).toMatch(
      /Read the host guide, then answer \d+ questions\./,
    );
    expect(atQuiz[1].words).toContain('Take the quiz');

    const passed = await (
      await setup({ attended: 3, passed: true })
    ).get('/path');
    const atCohost = stepper(passed.text);
    expect(atCohost[1].words).toContain('You passed the quiz.');
    expect(atCohost[1].words).toContain('See the quiz answers and tips');
    expect(atCohost[2].words).toContain('4 events need a co-host right now.');
    expect(squash(passed.text)).toMatch(
      /<a class="button" href="\/host\/path\/cohost"\s*>Find an event to co-host<\/a/,
    );
  });

  it('offers no co-host button when no event is open, and shows an accepted one', async () => {
    const { get } = await setup({
      attended: 3,
      passed: true,
      openEvents: async () => 0,
      cohosting: async () => [
        {
          title: 'Sample noodle night',
          dateTime: '2026-12-28T02:00:00Z',
          href: localUrl('/host/path/cohost'),
        },
      ],
    });
    const [, , cohost] = stepper((await get('/path')).text);
    expect(cohost.words).toContain("You're co-hosting Sample noodle night on");
    expect(cohost.words).toContain('No events need a co-host right now.');
    expect(cohost.words).not.toContain('Find an event to co-host');
  });

  it('keeps their own event open beside the step that waits', async () => {
    const { get } = await setup({
      who: hostWith(),
      feedback: async () => ({ step: 'waiting', eventTitle: 'Sample night' }),
    });
    const all = stepper((await get('/path')).text);
    expect(all.map((step) => step.state)).toEqual([
      'st-skip',
      'st-skip',
      'st-done',
      'st-now cur',
      'st-open',
    ]);
    expect(all.map((step) => step.open)).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(all[0].words).toContain("You don't need this step.");
    expect(all[2].words).toContain('You co-hosted Sample night.');
  });

  it('a host can still reach the guide and the quiz from a step they do not need', async () => {
    const { get } = await setup({ who: hostWith(), attended: 5 });
    const [, quiz] = stepper((await get('/path')).text);
    expect(quiz.state).toBe('st-skip');
    expect(quiz.words).toContain('Take the quiz');
    expect(quiz.words).toContain('Read the guide');
  });

  it('lays the steps across only once its script has run, one open at a time', async () => {
    const { get } = await setup({ attended: 3 });
    const { text } = await get('/path');
    const head = text.slice(0, text.indexOf('</head>'));
    expect(head).toContain(PATH_STEPS_READY.value);
    expect(text).toContain(PATH_STEPS_SCRIPT.value);
    // Without the class the list stays the phone's, on any screen.
    const wide = STYLE.value.slice(
      STYLE.value.indexOf('/* A computer, once the script has run'),
    );
    const rules = wide.slice(0, wide.indexOf('@media print'));
    expect(rules.match(/ol\.stepper/g)?.length).toBeGreaterThan(10);
    expect(
      rules
        .split('\n')
        .filter((line) => line.includes('ol.stepper') && !line.startsWith(' '))
        .every(
          (line) => line.startsWith('.steps-js ') || line.startsWith('@media'),
        ),
    ).toBe(true);
    // On paper every step's words show, closed or not.
    expect(STYLE.value).toContain(
      '@media print{ol.stepper>li>details::details-content{display:block;content-visibility:visible}}',
    );
    // Home's card has no stepper and no script for one.
    const home = (await get('')).text;
    expect(home).not.toContain('class="stepper"');
    expect(home).not.toContain(PATH_STEPS_SCRIPT.value);
  });

  it('the class the head script adds is the one the stylesheet waits for', () => {
    const added = /classList\.add\('([a-z-]+)'\)/.exec(PATH_STEPS_READY.value);
    expect(added?.[1]).toBe('steps-js');
    expect(STYLE.value).toContain(
      `.${added?.[1] ?? ''} ol.stepper{display:grid`,
    );
  });

  it('a host who was asked and did not answer in time is not told nobody was asked', async () => {
    const lapsed = await setup({
      attended: 3,
      passed: true,
      feedback: async () => ({ step: 'passed', eventTitle: 'Sample night' }),
    });
    const all = stepper((await lapsed.get('/path')).text);
    expect(all[3].state).toBe('st-skip');
    expect(all[3].words).toContain(
      "You don't have to wait. You can plan your own event now.",
    );
    expect(all[3].words).not.toContain('Nobody');
    expect(all[3].words).not.toContain("You don't need this step.");
    // The fold about who reads the answer stays, as it does while waiting.
    expect(all[3].words).toContain('Who sees what your host says?');
    // Still owing an earlier step: no word about planning, only the fold.
    const owing = await setup({
      attended: 1,
      passed: true,
      feedback: async () => ({ step: 'passed' }),
    });
    const owes = stepper((await owing.get('/path')).text);
    expect(owes[3].state).toBe('st-skip');
    expect(owes[3].words).not.toContain('plan your own event');
    expect(owes[3].words).toContain('Who sees what your host says?');
    expect(owes[0].state).toBe('st-now cur');
    // Step 5 does not send someone who co-hosted off to co-host.
    expect(owes[4].state).toBe('st-later');
    expect(owes[4].words).toContain('Finish the steps before this one first.');
    expect(owes[4].words).not.toContain('after you co-host');
    // Never asked (a host): the step is simply not theirs.
    const host = await setup({ who: hostWith() });
    const never = stepper((await host.get('/path')).text);
    expect(never[3].state).toBe('st-skip');
    expect(never[3].words).toContain("You don't need this step.");
    expect(never[3].words).not.toContain('Who sees');
  });

  it('step 3 keeps their co-hosting and the way to the open events in every state', async () => {
    const cohosting = async () => [
      {
        title: 'Sample noodle night',
        dateTime: '2026-12-28T02:00:00Z',
        href: localUrl('/host/path/cohost'),
      },
    ];
    const third = async (options: Parameters<typeof setup>[0]) => {
      const { text } = await (
        await setup({ ...options, cohosting })
      ).get('/path');
      return {
        step: stepper(text)[2],
        markup: squash(
          text.slice(text.indexOf('<ol class="stepper">')).split('<li')[3] ??
            '',
        ),
      };
    };
    const cases = [
      ['st-later', await third({ attended: 1 })],
      ['st-skip', await third({ who: hostWith() })],
      [
        'st-done',
        await third({
          feedback: async () => ({ step: 'done', eventTitle: 'Sample night' }),
        }),
      ],
    ] as const;
    for (const [state, { step, markup }] of cases) {
      expect(step.state, state).toBe(state);
      expect(step.words, state).toContain(
        "You're co-hosting Sample noodle night on",
      );
      expect(step.words, state).toContain('4 events need a co-host');
      expect(markup, state).toMatch(
        /<a href="\/host\/path\/cohost">4 events need a co-host<\/a>/,
      );
    }
  });

  it('says a count could not be read once, in its step, with no rule beside it', async () => {
    const { get } = await setup({ attended: down });
    const { text } = await get('/path');
    const all = stepper(text);
    expect(all[0].state).toBe('st-unknown');
    // Never Done on a read that failed, and never "0 of 3".
    expect(all[0].words).not.toContain('Done');
    expect(all[0].words).not.toMatch(/\d of 3/);
    expect(all[1].words).not.toContain('Opens after you attend');
    // With no step to mark, the unreadable one is the one open.
    expect(all.map((step) => step.open)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(all[0].words).toContain('t check your events right now.');
    // Once on the page, so once on paper too: step 2 only keeps the guide.
    expect(text.match(/t check your events right now\./g)).toHaveLength(1);
    expect(all[1].words).toContain('Read the guide any time');
    // Not again under the list.
    expect(text.slice(text.indexOf('</ol>'))).not.toMatch(
      /can(&#39;|')t check/,
    );

    const quizDown = await setup({ attended: 3, passed: down });
    const quiz = stepper((await quizDown.get('/path')).text);
    expect(quiz[1].state).toBe('st-unknown');
    expect(quiz.map((step) => step.open)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
  });

  it('a passed quiz keeps the way back to the guide', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { text } = await get('/path');
    expect(stepper(text)[1].words).toContain('Read the guide again');
    expect(squash(text)).toMatch(
      /<a href="\/host\/path\/guide">Read the guide again<\/a>/,
    );
  });

  it('styles: state in words on a computer, a readable current mark, the list on paper', () => {
    const css = STYLE.value;
    // The badge in a tick is hidden from the eye only.
    const badge = css.slice(
      css.indexOf('.steps-js ol.stepper>li>details>summary .badge{'),
    );
    expect(badge.slice(0, badge.indexOf('}'))).toContain(
      'clip-path:inset(50%)',
    );
    expect(badge.slice(0, badge.indexOf('}'))).not.toContain('display:none');
    // The current step's number uses the button's pair, never text on the accent.
    expect(css).toContain(
      'ol.stepper .mk.st-now,ol.stepper .mk.st-open{background:var(--btn);color:var(--btn-fg);border-color:var(--btn)}',
    );
    // Ticks across are for a screen: paper gets the list, every step's words showing.
    expect(css).toContain(
      '@media screen and (min-width:768px){\n.steps-js ol.stepper{display:grid',
    );
    // The ring round the open step: the accent, with a gap in the card's colour.
    expect(css).toContain(
      '.steps-js ol.stepper>li>details[open] .mk{box-shadow:0 0 0 3px var(--surface),0 0 0 5px var(--accent)}',
    );
    // A phone: buttons in an open step run its whole width.
    expect(css).toContain(
      '@media (max-width:767.98px){ol.stepper .d .button{display:flex;justify-content:center;box-sizing:border-box;width:100%}',
    );
    // Two open steps never overlap, with or without the end script.
    expect(css).toContain(
      '.steps-js ol.stepper>li:has(>details[open])~li>details[open]>.d{display:none}',
    );
  });
});

describe('the steps script, run in a page', () => {
  interface Fold {
    open: boolean;
    querySelector(selector: string): { click(): void } | null;
  }
  interface Win {
    matchMedia?: unknown;
    eval(code: string): void;
    document: { querySelectorAll(selector: string): ArrayLike<Fold> };
  }
  async function page(wide: boolean) {
    const { get } = await setup({
      who: hostWith(),
      feedback: async () => ({ step: 'waiting', eventTitle: 'Sample night' }),
    });
    const { text } = await get('/path');
    const body = text
      .slice(text.indexOf('<body'))
      .replace(/<script[\s\S]*?<\/script>/g, '');
    const window = new JSDOM(body, { runScripts: 'outside-only' })
      .window as Win;
    window.matchMedia = () => ({
      matches: wide,
      addEventListener: () => undefined,
    });
    window.eval(PATH_STEPS_SCRIPT.value);
    const folds = Array.from(
      window.document.querySelectorAll('ol.stepper>li>details'),
    );
    const click = (index: number) =>
      folds[index].querySelector('summary')?.click();
    return { open: () => folds.map((fold) => fold.open), click };
  }

  it('on a computer shows one step: the current one, then the one clicked, which stays open', async () => {
    const { open, click } = await page(true);
    // The page arrives with two open (the step that waits, and their own event).
    expect(open()).toEqual([false, false, false, true, false]);
    click(0);
    expect(open()).toEqual([true, false, false, false, false]);
    click(0);
    expect(open()).toEqual([true, false, false, false, false]);
    click(4);
    expect(open()).toEqual([false, false, false, false, true]);
  });

  it('on a phone leaves the list alone: any step opens and closes', async () => {
    const { open, click } = await page(false);
    expect(open()).toEqual([false, false, false, true, true]);
    click(0);
    expect(open()).toEqual([true, false, false, true, true]);
    click(3);
    expect(open()).toEqual([true, false, false, false, true]);
  });
});

describe('step 4: your host tells us how it went', () => {
  /** Each step's line as text, in order. */
  const plain = (markup: string) =>
    markup
      .replace(/<\/?bdi>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  /** Each step whole: its row and the words under it. */
  const steps = (text: string) =>
    [
      ...text.matchAll(
        /<li(?: class="[^"]*")?(?: aria-current="step")?>([\s\S]*?)<\/li>/g,
      ),
    ].map((m) => plain(m[1]));
  /** Each step's row as it shows closed: its name and its badge. */
  const rows = (text: string) =>
    [
      ...text.matchAll(
        /<summary>\s*<span class="mk[^>]*>[^<]*<\/span\s*>([\s\S]*?)<\/summary>/g,
      ),
    ].map((m) => plain(m[1]));
  const waiting = async () => ({
    step: 'waiting' as const,
    eventTitle: 'Sample <b>noodle</b> night',
  });
  const WHO_SEES = 'Who sees what your host says?';

  it('waits after the first co-hosted event, with a link to request their own', async () => {
    const { get } = await setup({ who: hostWith(), feedback: waiting });
    for (const path of ['/path']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get(path);
      const [attend, quiz, cohost, feedback, request] = steps(text);
      expect(currentStep(text), path).toContain(
        'Your host tells us how it went',
      );
      expect(feedback, path).toContain('Now');
      expect(feedback, path).toContain(
        'You co-hosted Sample &lt;b&gt;noodle&lt;/b&gt; night.',
      );
      expect(feedback, path).toContain(
        'We asked your host how it went, and leadership will read the answer.',
      );
      expect(feedback, path).toContain("You don't have to wait.");
      expect(feedback, path).toContain('You can plan your own event now.');
      expect(cohost, path).toContain('Done');
      // They don't have to wait: their own event is open, not later.
      expect(request, path).toContain('Open');
      expect(request, path).not.toContain('Later');
      // Events they went to and the quiz are Done only when they are.
      expect(attend, path).not.toContain('Done');
      expect(quiz, path).not.toContain('Done');
      expect(squash(text), path).toMatch(
        /<a class="button" href="\/host\/create"\s*>Host an event<\/a\s*>/,
      );
      // The title is shown as typed, never as markup.
      expect(text, path).toContain('Sample &lt;b&gt;noodle&lt;/b&gt; night');
    }
    expect((await get('/path')).text).toContain(WHO_SEES);
  });

  it('advances a member session too, with the link now that the gate opens it', async () => {
    const { get } = await setup({
      attended: 3,
      passed: true,
      feedback: waiting,
    });
    // Home's card says the same.
    expect(currentStep((await get('')).text)).toContain(
      'Your host tells us how it went',
    );
    const { text } = await get('/path');
    const [attend, quiz, cohost, feedback, request] = steps(text);
    expect(currentStep(text)).toContain('Your host tells us how it went');
    expect(attend).toContain('Done');
    expect(quiz).toContain('Done');
    expect(cohost).toContain('Done');
    expect(feedback).toContain('Now');
    expect(request).toContain('Open');
    // Steps 1 to 3 are done, so the request form is theirs (the gate agrees).
    expect(text).toContain('href="/host/create"');
  });

  it('goes on to their own event once a host answered', async () => {
    const { get } = await setup({
      who: hostWith(),
      feedback: async () => ({ step: 'done' }),
    });
    const { text } = await get('/path');
    const [, , cohost, feedback, request] = steps(text);
    expect(currentStep(text)).toContain('Request your own event');
    expect(cohost).toContain('Done');
    expect(feedback).toContain('Done');
    expect(request).toContain('Now');
    expect(request).toContain(
      'Your host has answered. Pick a date and tell us your plan. Leadership checks every request.',
    );
    expect(text).toContain(WHO_SEES);
    expect(squash(text)).toContain(
      'Only the leadership team, unless your host chooses to leave you a note. What leadership reads helps them with your first request.',
    );
  });

  it('moves on after 14 days without an answer', async () => {
    const { get } = await setup({
      attended: 3,
      passed: true,
      feedback: async () => ({ step: 'passed' }),
    });
    const { text } = await get('/path');
    const [, , cohost, feedback, request] = steps(text);
    expect(currentStep(text)).toContain('Request your own event');
    expect(cohost).toContain('Done');
    expect(feedback).toContain('Not needed');
    expect(request).toContain('Now');
    expect(text).not.toContain('Your host has answered');
  });

  const HOST_INTRO = 'You already host events with us';
  const INTRO = 'New hosts are always welcome. Take it one step at a time.';

  it.each(['waiting', 'done', 'passed'] as const)(
    'does not tell a host whose step is %s that they need no steps',
    async (step) => {
      const { get } = await setup({
        who: hostWith(),
        feedback: async () => ({ step }),
      });
      const { text } = await get('/path');
      expect(text).not.toContain(HOST_INTRO);
      expect(text).toContain(INTRO);
    },
  );

  it('keeps the host intro when nobody was asked, or it cannot be read', async () => {
    for (const feedback of [undefined, down]) {
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      const { get } = await setup({ who: hostWith(), feedback });
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      const { text } = await get('/path');
      expect(text).toContain(HOST_INTRO);
      expect(text).not.toContain(INTRO);
    }
  });

  it('looks as today for a host nobody was asked about', async () => {
    const { get } = await setup({ who: hostWith() });
    const { text } = await get('/path');
    const [attend, quiz, cohost, feedback, request] = rows(text);
    expect(currentStep(text)).toContain('Request your own event');
    expect([attend, quiz, cohost, feedback].join(' ')).not.toMatch(
      /Done|Now|Open|Later/,
    );
    expect(feedback).toBe('Your host tells us how it went Not needed');
    expect(request).toBe('Request your own event → Now');
    expect(text).not.toContain(WHO_SEES);
    expect(text).not.toContain('You co-hosted');
  });

  it('looks as today for a member nobody was asked about', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { text } = await get('/path');
    const [, , , feedback, request] = rows(text);
    expect(currentStep(text)).toContain('Co-host an event');
    expect(feedback).toBe('Your host tells us how it went Later');
    expect(request).toBe('Request your own event Later');
    expect(text).not.toContain(WHO_SEES);
  });

  it.each([
    ['fails', down],
    ['never answers', hangs],
  ])(
    'says Not available when the step %s, and the rest stays as today',
    async (_what, feedback) => {
      const { get } = await setup({ attended: 3, passed: true, feedback });
      const res = await get('/path');
      const [, , cohost, step, request] = rows(res.text);
      expect(res.status).toBe(200);
      expect(step).toBe('Your host tells us how it went Not available');
      expect(currentStep(res.text)).toContain('Co-host an event');
      expect(cohost).toContain('Now');
      expect(request).toContain('Later');
      // Never "not asked", "done" or "not needed" from a read that failed.
      expect(step).not.toMatch(/Done|Later|Not needed/);
    },
  );

  it('renders the same page for all four answers', async () => {
    const NOW = new Date('2026-12-23T20:00:00Z');
    const pages = await Promise.all(
      COMFORTS.map(async (answer) => {
        const { store } = memoryFeedbackStore(NOW, [
          {
            eventId: '900',
            eventTitle: 'Sample noodle night',
            eventAt: new Date('2026-12-22T03:00:00Z'),
            aboutId: '4242',
            askedId: '5151',
            closesAt: new Date('2027-01-05T03:00:00Z'),
            answer,
            privateNote: `PRIVATE ${answer}`,
            answeredAt: NOW,
            version: 2,
          },
        ]);
        const { get } = await setup({
          who: hostWith(),
          feedback: (id) => feedbackOf(store, async () => [], id, NOW),
        });
        return samePage((await get('/path')).text);
      }),
    );
    expect(pages[0]).toContain('Your host has answered.');
    expect(new Set(pages).size).toBe(1);
    expect(pages[0]).not.toMatch(/PRIVATE|With some support|Not yet|didn/);
  });

  describe('after the feedback was deleted', () => {
    it.each<{ answer: 'yes' | null }>([{ answer: 'yes' }, { answer: null }])(
      'the page is the same as before (answer: $answer)',
      async ({ answer }) => {
        const eventAt = new Date('2026-12-23T03:00:00Z');
        const { store } = memoryFeedbackStore(
          new Date('2026-12-20T00:00:00Z'),
          [
            {
              eventAt,
              aboutId: '4242',
              closesAt: new Date('2027-01-06T03:00:00Z'),
              answer,
            },
          ],
        );
        const hosted = async () => [
          {
            eventId: '900',
            title: 'Sample noodle night',
            dateTime: eventAt.toISOString(),
            hostIds: ['4242', '5151'],
          },
        ];
        const later = new Date('2027-12-24T03:00:00Z');
        const { get } = await setup({
          attended: 3,
          passed: true,
          feedback: (id) => feedbackOf(store, hosted, id, later),
        });
        const before = await get('/path');
        expect(await store.purge(later)).toBe(1);
        const after = await get('/path');
        expect(samePage(after.text)).toBe(samePage(before.text));
        const [, , cohost, , request] = rows(after.text);
        expect(cohost).toContain('Done');
        expect(request).toContain('Now');
      },
    );

    it('says what is kept, where it says who sees the answer', async () => {
      const { get } = await setup({ feedback: async () => ({ step: 'done' }) });
      expect(squash((await get('/path')).text)).toContain(
        'We delete what your host says 12 months after the event. After that we only keep your Meetup number and that this step is done.',
      );
    });
  });
});

describe('a note from a host', () => {
  const note = {
    eventTitle: 'Sample noodle night',
    eventAt: new Date('2026-12-23T03:00:00Z'),
    from: 'Sample Dee',
    text: 'Thanks for greeting <b>everyone</b> at the door!',
  };

  it('shows the co-host the note, with who wrote it and the event', async () => {
    const { get } = await setup({
      who: hostWith(),
      feedback: async () => ({ step: 'done' }),
      notes: async () => [
        note,
        { ...note, eventTitle: 'Sample hike', from: undefined, text: 'Second' },
      ],
    });
    const text = squash((await get('/path')).text.replace(/<\/?bdi>/g, ''));
    expect(text).toContain('A note from Sample Dee');
    expect(text).toContain('Sample noodle night · Tue, Dec 22');
    // No name on record: still shown.
    expect(text).toContain('A note from your host');
    expect(text.indexOf('A note from Sample Dee')).toBeLessThan(
      text.indexOf('A note from your host'),
    );
  });

  it('escapes the note', async () => {
    const { get } = await setup({ notes: async () => [note] });
    const { text } = await get('/path');
    expect(text).toContain(
      'Thanks for greeting &lt;b&gt;everyone&lt;/b&gt; at the door!',
    );
    expect(text).not.toContain('<b>everyone</b>');
  });

  it("reads only the signed-in person's step and notes, whatever the address says", async () => {
    const feedback = vi.fn(async (_id: string) => ({ step: 'none' as const }));
    const notes = vi.fn(async (_id: string) => []);
    const { get } = await setup({ feedback, notes });
    for (const path of [
      '/path?member=999',
      '/path?memberId=999&about=999&id=999',
      '?member=999',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      expect((await get(path)).status, path).toBe(200);
    }
    expect(feedback).toHaveBeenCalled();
    expect(notes).toHaveBeenCalled();
    [...feedback.mock.calls, ...notes.mock.calls].forEach(([id]) =>
      expect(id).toBe('4242'),
    );
  });

  it("says nothing when there is no note, and is not on Home's card", async () => {
    const none = await setup();
    expect((await none.get('/path')).text).not.toMatch(/note from|no note/i);
    const some = await setup({ notes: async () => [note] });
    expect((await some.get('')).text).not.toContain('A note from');
  });

  it.each([
    ['fails', down],
    ['never answers', hangs],
  ])('says so when the notes read %s', async (_what, notes) => {
    const { get } = await setup({ notes });
    const res = await get('/path');
    expect(res.status).toBe(200);
    expect(res.text).toContain("We can't check for notes right now.");
    expect(res.text).toContain('Become a host');
  });

  it('shows the same page with a note for "Yes" and for "They didn\'t come", and never the answer', async () => {
    const NOW = new Date('2026-12-23T20:00:00Z');
    const page = async (answer: 'yes' | 'absent') => {
      const { store } = memoryFeedbackStore(NOW, [
        {
          eventId: '900',
          eventTitle: 'Sample noodle night',
          eventAt: new Date('2026-12-23T03:00:00Z'),
          aboutId: '4242',
          askedId: '5151',
          closesAt: new Date('2027-01-05T03:00:00Z'),
          answer,
          privateNote: 'PRIVATE words',
          sharedNote: 'SHARED words',
          sharedAt: NOW,
          answeredAt: NOW,
          version: 2,
        },
      ]);
      const { get } = await setup({
        who: hostWith(),
        feedback: (id) => feedbackOf(store, async () => [], id, NOW),
        notes: async (id) =>
          (await store.notesFor(id)).map((n) => ({
            eventTitle: n.eventTitle,
            eventAt: n.eventAt,
            from: 'Sample Dee',
            text: n.sharedNote,
          })),
      });
      return samePage((await get('/path')).text);
    };
    const yes = await page('yes');
    expect(yes).toContain('SHARED words');
    expect(yes).not.toMatch(/PRIVATE|badge ok">Yes|didn/);
    expect(await page('absent')).toBe(yes);
  });
});

const LOW_COUNT = 'Number looks too low? Tell an Organizer.';

describe('a count that looks too low', () => {
  it.each([0, 2])('%i events: the path says who to tell', async (attended) => {
    const { get } = await setup({ attended });
    expect(squash((await get('/path')).text)).toContain(LOW_COUNT);
  });

  it('so does the quiz, when it is refused for too few events', async () => {
    const { get, post } = await setup({ attended: 2 });
    expect(squash((await get('/path/quiz')).text)).toContain(LOW_COUNT);
    const refused = await post(RIGHT);
    expect(refused.status).toBe(403);
    expect(squash(refused.text)).toContain(LOW_COUNT);
  });

  it.each([
    ['3 events', 3],
    ['attendance unavailable', down],
  ])('%s: neither page says it', async (_name, attended) => {
    const { get, post } = await setup({ attended });
    const pages = [
      await get('/path'),
      await get('/path/quiz'),
      await post({ ...RIGHT, q1: wrongFor(0) }),
    ];
    for (const { text } of pages) {
      expect(text).not.toContain('too low');
    }
  });
});

describe('a host with a low count', () => {
  it('is not told to report it: they do not need the events', async () => {
    const { get, post } = await setup({
      who: hostWith(['leadership']),
      attended: 2,
    });
    const pages = [
      await get('/path'),
      await get('/path/quiz'),
      await post(RIGHT),
    ];
    for (const { text } of pages) {
      expect(text).not.toContain('too low');
    }
  });
});

describe('when something cannot be read', () => {
  it.each([
    ['fails', down],
    ['hangs', hangs],
  ])(
    'attendance %s: says so, shows no number and no quiz link',
    async (_name, attended) => {
      const { get } = await setup({ attended });
      for (const path of ['', '/path', '/path/guide']) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const { status, text } = await get(path);
        expect(status, path).toBe(200);
        expect(squash(text), path).toContain('check your events right now');
        expect(text, path).not.toMatch(/\d of 3/);
        expect(text, path).not.toContain('href="/host/path/quiz"');
        expect(currentStep(text), path).toBeUndefined();
      }
    },
  );

  it('the quiz result fails: says so, with no quiz link', async () => {
    const { get } = await setup({ attended: 3, passed: down });
    const { status, text } = await get('/path');
    expect(status).toBe(200);
    expect(text).toContain('You attended 3 events.');
    expect(squash(text)).toContain('check your quiz result right now');
    expect(text).not.toContain('href="/host/path/quiz"');
    expect(currentStep(text)).toBeUndefined();
  });

  // The real service over a store that cannot answer.
  it.each([
    ['rejects', () => Promise.reject(new Error('db down'))],
    ['hangs', () => new Promise<never>(() => undefined)],
    [
      'opens but every read fails',
      async () => ({
        get: (): Promise<StoredFlag> => Promise.reject(new Error('db down')),
        isTester: (): Promise<boolean> => Promise.reject(new Error('db down')),
      }),
    ],
  ])(
    'the database down (the store %s): Home loads without the feature',
    async (_name, store) => {
      const service = featureService(store, { deadlineMs: 50 });
      const { get } = await setup({
        enabled: (key, who) => service.enabled(key, who),
        attended: down,
        passed: down,
      });
      const home = await get('');
      expect(home.status).toBe(200);
      expect(home.text).toContain('Your Wrapped');
      expect(home.text).toContain('href="/host/wrapped"');
      expect(home.text).not.toContain('/host/path');
      expect((await get('/path')).status).toBe(404);
    },
  );
});

const RESULTS = '/host/path/quiz/results';

/** As the page escapes text. */
const escaped = (text: string) =>
  text.replaceAll("'", '&#39;').replaceAll('"', '&quot;');
const RIGHT = Object.fromEntries(
  QUIZ_QUESTIONS.map((q) => [`q${q.field}`, String(q.correct)]),
);
/** The right answer's message without its "Correct. ". */
const rightTip = ({ answers, correct }: (typeof QUIZ_QUESTIONS)[number]) =>
  answers[correct].message.replace(/^Correct\. /, '');
const wrongFor = (i: number) => String((QUIZ_QUESTIONS[i].correct + 1) % 3);
const messageOf = (i: number, value: string) =>
  escaped(QUIZ_QUESTIONS[i].answers[Number(value)].message);
/** The page's words with no tags, so a link inside a message does not split it. */
const untagged = (page: string) => squash(page.replace(/<[^>]+>/g, ''));
/** Fails when the page has any message, other than those expected, as text. */
const expectMessages = (page: string, expected: string[]) => {
  const all = QUIZ_QUESTIONS.flatMap((q) =>
    q.answers.map((a) => escaped(a.message)),
  );
  const text = untagged(page);
  expect(all.filter((message) => text.includes(message)).sort()).toEqual(
    [...expected].sort(),
  );
  // Nor a right-answer tip in any other form.
  QUIZ_QUESTIONS.forEach((q) => {
    const right = escaped(q.answers[q.correct].message);
    expect(text.includes(escaped(rightTip(q))), q.id).toBe(
      expected.includes(right),
    );
  });
};
/** Each question's message in its legend, as [class, text]. */
const legendMessages = (page: string) =>
  [...page.matchAll(/<legend>([\s\S]*?)<\/legend>/g)].map((legend) => {
    const [, tone, text] =
      /<span class="([^"]+)"\s*>([\s\S]*?)<\/span\s*>/.exec(legend[1]) ?? [];
    return [tone, untagged(text).trim()];
  });
/** The checked answers, as "q1=2". */
const checked = (text: string) =>
  [...text.matchAll(/name="(q\d)" value="(\d)" checked/g)].map(
    (m) => `${m[1]}=${m[2]}`,
  );

describe('the guide', () => {
  it.each([0, 3])(
    'anyone in the audience can read the guide (%i events)',
    async (attended) => {
      const { status, text } = await (
        await setup({ attended })
      ).get('/path/guide');
      expect(status).toBe(200);
      for (const { title, points } of GUIDE_SECTIONS) {
        expect(text).toContain(`<h2>${title}</h2>`);
        for (const point of points) {
          expect(untagged(text)).toContain(
            escaped(typeof point === 'string' ? point : point.text),
          );
        }
      }
      // The short link the app sends on to the wiki.
      expect(text).toContain('href="/guest-host"');
      expect(SHORT_LINKS['/guest-host']).toBe(GUEST_HOST_GUIDE_URL);
      expect(text.includes('href="/host/path/quiz"')).toBe(attended === 3);
    },
  );

  it('under 3 events it says when the quiz opens', async () => {
    const { text } = await (await setup({ attended: 2 })).get('/path/guide');
    expect(squash(text)).toContain('The quiz opens after 3 events.');
  });
});

describe('the quiz page', () => {
  it('has every question and answer, none chosen', async () => {
    const { status, text } = await (
      await setup({ attended: 3 })
    ).get('/path/quiz');
    expect(status).toBe(200);
    expect(text.match(/<fieldset/g)).toHaveLength(9);
    expect(squash(text)).toContain('9 questions, and you need them all');
    expect(text.match(/<input type="radio"/g)).toHaveLength(27);
    for (const q of QUIZ_QUESTIONS) {
      expect(squash(text)).toContain(escaped(q.text));
      for (const answer of q.answers) {
        expect(squash(text)).toContain(escaped(answer.text));
      }
    }
    expect(checked(text)).toEqual([]);
  });

  it('the page never contains which answer is correct before a try', async () => {
    const { text } = await (await setup({ attended: 3 })).get('/path/quiz');
    expectMessages(text, []);
    expect(text).not.toMatch(/Not quite|Right\.|Correct\.|class="field-/);
    expect(text).not.toMatch(/correct/i);
    // Every answer's markup is the same but for its number and words.
    const shapes = [...text.matchAll(/<input type="radio"[^>]*>/g)].map((m) =>
      m[0].replace(/\d/g, 'N'),
    );
    expect(new Set(shapes).size).toBe(1);
  });

  it('2 events: no form, and it says how many are needed', async () => {
    const { status, text } = await (
      await setup({ attended: 2 })
    ).get('/path/quiz');
    expect(status).toBe(200);
    expect(text).not.toContain('<input type="radio"');
    expect(squash(text)).toContain('The quiz opens after 3 events.');
  });

  it('someone who already passed sees that, not the quiz', async () => {
    const { status, text } = await (
      await setup({ attended: 3, passed: true })
    ).get('/path/quiz');
    expect(status).toBe(200);
    expect(text).toContain('You already passed the quiz');
    expect(text).toContain(`href="${RESULTS}"`);
    expect(text).not.toContain('<input type="radio"');
  });

  it('a leader who passed can still read the questions, and it says they passed', async () => {
    const { get } = await setup({
      who: hostWith(['leadership']),
      attended: 3,
      passed: true,
    });
    const { status, text } = await get('/path/quiz');
    expect(status).toBe(200);
    expect(squash(text)).toContain('You passed the quiz.');
    expect(text.match(/<input type="radio"/g)).toHaveLength(27);
    // Still nothing about which answers are correct.
    expect(checked(text)).toEqual([]);
    expectMessages(text, []);
    for (const path of ['/path', '/path/guide']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const page = squash((await get(path)).text);
      expect(page, path).toContain('Read the quiz questions');
      expect(page, path).not.toContain('Take the quiz');
    }
  });

  it('a member or another staff role who passed gets no link to the questions', async () => {
    for (const who of [MEMBER, hostWith(['moderator'])]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { get } = await setup({ who, attended: 3, passed: true });
      // eslint-disable-next-line no-await-in-loop -- in order
      const quiz = await get('/path/quiz');
      expect(quiz.text).not.toContain('<input type="radio"');
      // eslint-disable-next-line no-await-in-loop -- in order
      const path = await get('/path');
      expect(path.text).not.toContain('Read the quiz questions');
    }
  });

  it.each([
    ['attendance', { attended: down }, 'check your events right now'],
    [
      'the quiz result',
      { attended: 3, passed: down },
      'check your quiz result',
    ],
  ])('%s unavailable: says so, no form', async (_name, options, message) => {
    const { status, text } = await (await setup(options)).get('/path/quiz');
    expect(status).toBe(503);
    expect(squash(text)).toContain(message);
    expect(text).not.toContain('<input type="radio"');
  });
});

describe('answering the quiz', () => {
  it('all correct saves the pass and redirects', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    const res = await post(RIGHT);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host/path/quiz/results?passed=1');
    expect(recordPass).toHaveBeenCalledTimes(1);
    expect(recordPass).toHaveBeenCalledWith('4242', QUIZ_VERSION);
  });

  it('one wrong: nothing saved, the reason shows, other answers stay selected', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    const res = await post({ ...RIGHT, q3: wrongFor(3) });
    expect(res.status).toBe(422);
    expect(recordPass).not.toHaveBeenCalled();
    expectMessages(
      res.text,
      QUIZ_QUESTIONS.map((q, i) =>
        messageOf(i, i === 3 ? wrongFor(3) : String(q.correct)),
      ),
    );
    expect(checked(res.text)).toEqual(
      Object.entries({ ...RIGHT, q3: wrongFor(3) }).map(
        ([name, value]) => `${name}=${value}`,
      ),
    );
  });

  it.each([1, 2])(
    'every wrong answer gets its own message (wrong answer %i), in the legend, styled as an error',
    async (offset) => {
      const { post } = await setup({ attended: 3 });
      const answers = QUIZ_QUESTIONS.map((q) =>
        String((q.correct + offset) % 3),
      );
      const { text } = await post(
        Object.fromEntries(
          answers.map((value, i) => [`q${QUIZ_QUESTIONS[i].field}`, value]),
        ),
      );
      const expected = answers.map((value, i) => messageOf(i, value));
      expectMessages(text, expected);
      expect(legendMessages(text)).toEqual(
        expected.map((message) => ['field-error', message]),
      );
    },
  );

  it('right answers get a tip styled as success; an unanswered one gives nothing away', async () => {
    const { post } = await setup({ attended: 3 });
    const { q5: _q5, ...rest } = RIGHT;
    const { text } = await post({ ...rest, q3: wrongFor(3) });
    expect(legendMessages(text)).toEqual(
      QUIZ_QUESTIONS.map((q, i) => {
        if (i === 5) {
          return ['field-error', 'Choose an answer.'];
        }
        return i === 3
          ? ['field-error', messageOf(3, wrongFor(3))]
          : ['field-ok', messageOf(i, String(q.correct))];
      }),
    );
    expect(squash(text)).not.toContain(escaped(rightTip(QUIZ_QUESTIONS[5])));
    expect(squash(text)).not.toContain(escaped(rightTip(QUIZ_QUESTIONS[3])));
  });

  it('the quiz result unavailable: a failed try does not say "Not passed yet"', async () => {
    const { post } = await setup({ attended: 3, passed: down });
    const res = await post({ ...RIGHT, q3: wrongFor(3) });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('Not passed yet');
    expect(res.text).toMatch(/<title>This try: Host quiz/);
    expect(squash(res.text)).toContain('This try: 8 of 9 correct.');
    expect(res.text).not.toContain('You passed the quiz');
  });

  it.each([
    ['a member', MEMBER],
    ['another staff role', hostWith(['moderator'])],
  ])(
    '%s who already passed and sends wrong answers is told so, without the questions',
    async (_name, who) => {
      const { post, recordPass } = await setup({
        who,
        attended: 3,
        passed: true,
      });
      const res = await post({ ...RIGHT, q3: wrongFor(3) });
      expect(res.status).toBe(200);
      expect(squash(res.text)).toContain(
        'You already passed the quiz. It never expires.',
      );
      expect(res.text).toContain(`href="${RESULTS}"`);
      expect(res.text).not.toContain('<input type="radio"');
      expectMessages(res.text, []);
      expect(recordPass).not.toHaveBeenCalled();
    },
  );

  it('a failed try: the title starts with "Not passed yet", and the summary links to each question to fix', async () => {
    const { post } = await setup({ attended: 3 });
    const { q5: _q5, ...rest } = RIGHT;
    const { text } = await post({ ...rest, q3: wrongFor(3) });
    expect(text).toMatch(/<title>Not passed yet/);
    // Encouraging, the pointing dumpling: never the "oops" one.
    expect(text.match(/class="dumpling"/g)).toHaveLength(1);
    expect(text).toMatch(
      /<div class="note attn">\s*<div class="with-dumpling">\s*<svg/,
    );
    // The pointing arm is drawn; the frown and the drop are not.
    expect(text).toContain('M59 52h12M67 48l4 4-4 4');
    expect(text).not.toContain('M54 26c-2 3-2 5 0 6 2-1 2-3 0-6z');
    expect(text).not.toContain('M21 42l5 2M43 42l-5 2');
    const summary = [
      ...text.matchAll(/<a href="#(q\d)"\s*>([\s\S]*?)<\/a\s*>/g),
    ].map((m) => [m[1], squash(m[2]).trim()]);
    expect(summary).toEqual([
      ['q3', escaped(`4. ${QUIZ_QUESTIONS[3].text}`)],
      ['q5', escaped(`6. ${QUIZ_QUESTIONS[5].text}`)],
    ]);
    // Each link has exactly one place to land.
    for (const id of ['q3', 'q5']) {
      expect(text.split(` id="${id}"`)).toHaveLength(2);
    }
  });

  it('a wrong try after passing saves nothing, and says the pass still counts', async () => {
    const { post, recordPass } = await setup({
      who: hostWith(['leadership']),
      attended: 3,
      passed: true,
    });
    const res = await post({ ...RIGHT, q3: wrongFor(3) });
    expect(res.status).toBe(422);
    expect(recordPass).not.toHaveBeenCalled();
    expect(squash(res.text)).toContain('You passed the quiz.');
    expect(res.text).not.toContain('Not passed yet');
    expect(squash(res.text)).toContain(messageOf(3, wrongFor(3)));
  });

  it('an unanswered question is named', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    const { q5: _q5, ...rest } = RIGHT;
    const res = await post(rest);
    expect(res.status).toBe(422);
    expect(recordPass).not.toHaveBeenCalled();
    // Once in the note at the top, once as the question itself.
    expect(
      squash(res.text).split(escaped(QUIZ_QUESTIONS[5].text)),
    ).toHaveLength(3);
    expect(res.text).toContain('Choose an answer');
    expect(squash(res.text)).not.toContain(
      escaped(rightTip(QUIZ_QUESTIONS[5])),
    );
  });

  it('a form from before the no-show question: its answers stay on their questions, and only the new one is asked for', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    // What the 8-question page sent, all correct.
    const res = await post({
      q1: '1',
      q2: '2',
      q3: '2',
      q4: '0',
      q5: '1',
      q6: '0',
      q7: '2',
      q8: '1',
    });
    expect(res.status).toBe(422);
    expect(recordPass).not.toHaveBeenCalled();
    expect(squash(res.text)).toContain('Not passed yet: 8 of 9 correct.');
    const toFix = [...res.text.matchAll(/<a href="#(q\d)"/g)].map((m) => m[1]);
    expect(toFix).toEqual(['q9']);
    expect(checked(res.text)).toHaveLength(8);
    // The new question is the third.
    expect(legendMessages(res.text).map(([tone]) => tone)).toEqual(
      QUIZ_QUESTIONS.map(
        (_, i) => ['field-ok', 'field-error'][Number(i === 2)],
      ),
    );
  });

  it('a question answered twice in one form is unanswered', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    const res = await post({ ...RIGHT, q1: [RIGHT.q1, RIGHT.q1] });
    expect(res.status).toBe(422);
    expect(legendMessages(res.text)[0]).toEqual([
      'field-error',
      'Choose an answer.',
    ]);
    expect(checked(res.text)).toHaveLength(8);
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('an answer that does not exist is unanswered, and is not echoed', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    const res = await post({ ...RIGHT, q1: '"><script>x</script>' });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('<script>x');
    expect(res.text).toContain('Choose an answer');
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('2 events: POST refused and nothing saved', async () => {
    const { post, recordPass } = await setup({ attended: 2 });
    const res = await post(RIGHT);
    expect(res.status).toBe(403);
    expect(squash(res.text)).toContain('The quiz opens after 3 events.');
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('a host with 2 events is refused too', async () => {
    const { post, recordPass } = await setup({ attended: 2, who: hostWith() });
    expect((await post(RIGHT)).status).toBe(403);
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('flag off: POST is 404 and nothing saved', async () => {
    const { post, recordPass } = await setup({
      attended: 3,
      enabled: async () => false,
    });
    expect((await post(RIGHT)).status).toBe(404);
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('attendance unavailable: POST refused, not treated as 0', async () => {
    const { post, recordPass } = await setup({ attended: down });
    const res = await post(RIGHT);
    expect(res.status).toBe(503);
    expect(squash(res.text)).toContain('check your events right now');
    expect(res.text).not.toContain('The quiz opens after');
    expect(recordPass).not.toHaveBeenCalled();
  });

  it('a missing CSRF token is refused', async () => {
    const { post, recordPass } = await setup({ attended: 3 });
    expect((await post({ ...RIGHT, _csrf: '' })).status).toBe(403);
    expect(recordPass).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', down],
    ['hangs', hangs],
  ])(
    'the save %s: says to try again, answers kept, no tips',
    async (_n, recordPass) => {
      const { post } = await setup({ attended: 3, recordPass });
      const res = await post(RIGHT);
      expect(res.status).toBe(503);
      expect(squash(res.text)).toContain('Try again in a minute');
      expect(checked(res.text)).toHaveLength(9);
      expect(squash(res.text)).toContain('All your answers are correct, but');
      expectMessages(res.text, []);
      expect(res.text).not.toContain(RESULTS);
    },
  );
});

describe('the link to the Organizers', () => {
  /** As the page has it: these words, this address, opened safely. */
  const links = (page: string) =>
    [...page.matchAll(/<a\s([^>]*op=leaders[^>]*)>([^<]*)<\/a\s*>/g)].map(
      (m) => [squash(m[1]).trim(), m[2]],
    );
  const SAFE =
    'href="https://www.meetup.com/1-5genasians/members/?op=leaders" rel="noopener noreferrer" target="_blank"';

  it('is in the guide once, on the point about someone making others uncomfortable', async () => {
    const { text } = await (await setup()).get('/path/guide');
    expect(links(text)).toEqual([[SAFE, 'the Organizers']]);
    expect(untagged(text)).toContain(
      'if you feel safe doing it, then tell the Organizers.',
    );
  });

  it.each([
    ['0', 'the Organizers'],
    ['1', 'The Organizers'],
    ['2', 'the Organizers'],
  ])('is in the tip for answer %s', async (value, words) => {
    const { post } = await setup({ attended: 3 });
    const { q1: _q1, ...rest } = RIGHT;
    const { text } = await post({ ...rest, q2: value });
    expect(links(text)).toEqual([[SAFE, words]]);
  });

  it('is on the results page, and not on the quiz before a try', async () => {
    const passed = await setup({ attended: 3, passed: true });
    const results = await passed.get('/path/quiz/results');
    expect(links(results.text)).toEqual([[SAFE, 'the Organizers']]);
    const quiz = await (await setup({ attended: 3 })).get('/path/quiz');
    expect(links(quiz.text)).toEqual([]);
  });

  it('linkedText escapes everything around and inside the link, and drops an address that is not allowed', () => {
    const text = 'a <b> "The <i>" & c';
    const url = 'https://www.meetup.com/x/';
    expect(String(linkedText(text, { words: 'the <i>', url }))).toMatch(
      /^a &lt;b&gt; &quot;<a\s[^>]*>The &lt;i&gt;<\/a\s*>&quot; &amp; c$/,
    );
    const plain = 'a &lt;b&gt; &quot;The &lt;i&gt;&quot; &amp; c';
    for (const link of [
      undefined,
      { words: 'nowhere', url },
      { words: 'the <i>', url: 'javascript:alert(1)' },
      { words: 'the <i>', url: 'https://example.com/' },
    ]) {
      expect(String(linkedText(text, link))).toBe(plain);
    }
  });
});

describe('the quiz results', () => {
  /** Without tags, as it is read out. */
  const words = (page: string) =>
    squash(page.replace(/<\/?a\b[^>]*>/g, '').replace(/<[^>]+>/g, ' '));

  it('every question in order, each with its correct answer and full tip', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { status, text } = await get('/path/quiz/results');
    expect(status).toBe(200);
    expect(text).toContain('<h1>Host quiz</h1>');
    let from = 0;
    QUIZ_QUESTIONS.forEach((q, i) => {
      const { text: answer, message } = q.answers[q.correct];
      const at = words(text).indexOf(
        escaped(`${i + 1}. ${q.text} Answer: ${answer} ${message}`),
        from,
      );
      expect(at, q.id).toBeGreaterThan(-1);
      from = at + 1;
    });
    expect(text.match(/<h2>/g)).toHaveLength(9);
    expectMessages(
      text,
      QUIZ_QUESTIONS.map((q, i) => messageOf(i, String(q.correct))),
    );
  });

  it('is plain content that stays until they leave, with a way on at the top and bottom', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const res = await get('/path/quiz/results?passed=1');
    const main = /<main[\s\S]*<\/main>/.exec(res.text)?.[0] ?? '';
    expect(main).toContain('You passed!');
    expect(main).not.toMatch(/<(form|input|fieldset|button)|disabled/);
    // Just passed: the cheering dumpling. A later visit is plain.
    expect(main.match(/class="dumpling"/g)).toHaveLength(1);
    const later = await get('/path/quiz/results');
    expect(later.text).toContain('You passed the quiz.');
    expect(later.text).not.toContain('class="dumpling');
    expect(res.text).not.toMatch(/http-equiv="refresh"/i);
    expect(res.headers).not.toHaveProperty('refresh');
    const page = squash(res.text);
    const button =
      /<a class="button" href="\/host\/path" ?>Continue to Become a host</g;
    const places = [...page.matchAll(button)].map((m) => m.index);
    expect(places).toHaveLength(2);
    expect(places[0]).toBeGreaterThan(page.indexOf('You passed!'));
    expect(places[0]).toBeLessThan(page.indexOf('<h2>'));
    expect(places[1]).toBeGreaterThan(page.lastIndexOf('<h2>'));
  });

  it('says "You passed! All 9 correct." only right after passing', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const after = await get('/path/quiz/results?passed=1');
    expect(after.text).toContain('You passed! All 9 correct.');
    expect(after.text).toMatch(/<title>You passed: Host quiz/);
    const later = await get('/path/quiz/results');
    expect(later.text).toContain('You passed the quiz.');
    expect(later.text).not.toContain('You passed!');
    expect(later.text).toMatch(/<title>Host quiz results/);
  });

  it.each(['', '?passed=1'])(
    'not passed%s: sent to the path, even a leader, with no answers',
    async (query) => {
      for (const who of [MEMBER, hostWith(['leadership'])]) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const { get } = await setup({ who, attended: 3 });
        // eslint-disable-next-line no-await-in-loop -- in order
        const res = await get(`/path/quiz/results${query}`);
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe('/host/path');
        expectMessages(res.text, []);
      }
    },
  );

  it.each([
    ['fails', down],
    ['hangs', hangs],
  ])('the saved result %s: says so, with no answers', async (_name, passed) => {
    const { get } = await setup({ attended: 3, passed });
    const { status, text } = await get('/path/quiz/results?passed=1');
    expect(status).toBe(503);
    expect(squash(text)).toContain('check your quiz result right now');
    expect(text).not.toContain('You passed');
    expect(text).not.toContain('Answer:');
    expectMessages(text, []);
  });

  it('attendance unavailable: still shown, as the pass is all it needs', async () => {
    const { get } = await setup({ attended: down, passed: true });
    expect((await get('/path/quiz/results')).status).toBe(200);
  });

  it('signed out: the answers are not shown', async () => {
    const { req } = await setup({ attended: 3, passed: true });
    const res = await req.get('/host/path/quiz/results?passed=1');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/host/login');
    expectMessages(res.text, []);
  });

  it('the path links to them for anyone who passed, and only them', async () => {
    const link = 'See the quiz answers and tips';
    for (const who of [MEMBER, hostWith(['leadership'])]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { get } = await setup({ who, attended: 3, passed: true });
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get('/path?passed=1');
      expect(squash(text)).toContain(link);
      expect(text).toContain(`href="${RESULTS}"`);
      // The tips themselves are on the results page only.
      expect(text).not.toContain('Worth remembering');
      expect(text).not.toContain('You passed!');
      expectMessages(text, []);
    }
    for (const passed of [false, down]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { get } = await setup({ attended: 3, passed });
      // eslint-disable-next-line no-await-in-loop -- in order
      expect((await get('/path?passed=1')).text).not.toContain(RESULTS);
    }
  });
});

describe('the way to their own event, for someone who is not a host yet', () => {
  const squashed = (text: string) => text.replace(/\s+/g, ' ');
  const NOTE_LINK = /<a href="\/host\/create" ?>Request your own event<\/a ?>/;
  const BUTTON =
    /<a class="button" href="\/host\/create" ?>Host an event<\/a ?>/;
  const done = { attended: 3, passed: true };

  it('links the request form while a host is still asked', async () => {
    const { get } = await setup({
      ...done,
      feedback: async () => ({
        step: 'waiting',
        eventTitle: 'Sample noodle night',
      }),
    });
    const text = squashed((await get('/path')).text);
    expect(text).toContain('You can plan your own event now.');
    expect(text).toMatch(NOTE_LINK);
    expect(text).toMatch(BUTTON);
  });

  it.each(['done', 'passed'] as const)(
    'shows the button once the feedback step is %s',
    async (step) => {
      const { get } = await setup({
        ...done,
        feedback: async () => ({ step }),
      });
      expect(squashed((await get('/path')).text)).toMatch(BUTTON);
    },
  );

  it.each([
    ['nobody was asked about them', { ...done }],
    [
      'the quiz is not passed',
      {
        attended: 3,
        passed: false,
        feedback: async () => ({ step: 'done' as const }),
      },
    ],
    [
      'they went to too few events',
      {
        attended: 2,
        passed: true,
        feedback: async () => ({ step: 'waiting' as const }),
      },
    ],
    [
      'the events cannot be read',
      {
        attended: async () => {
          throw new Error('snapshot');
        },
        passed: true,
        feedback: async () => ({ step: 'waiting' as const }),
      },
    ],
    [
      'the quiz cannot be read',
      {
        attended: 3,
        passed: async () => {
          throw new Error('db');
        },
        feedback: async () => ({ step: 'done' as const }),
      },
    ],
  ])('shows no way in when %s', async (_what, options) => {
    const { get } = await setup(options);
    const { status, text } = await get('/path');
    expect(status).toBe(200);
    expect(text).not.toContain('/host/create');
    // Home's card promises no more than the page does.
    const home = (await get('')).text.replace(/\s+/g, ' ');
    expect(home).not.toContain('You can plan your own event now');
    expect(home).not.toContain("You don't have to wait");
    expect(home).not.toContain('Pick a date');
    expect(home).not.toContain('/host/create');
  });
});

describe('steps 4 and 5 never promise what the form would refuse', () => {
  const steps = (text: string) =>
    [
      ...text.matchAll(
        /<li(?: class="[^"]*")?(?: aria-current="step")?>([\s\S]*?)<\/li>/g,
      ),
    ].map((m) =>
      m[1]
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
  const squashed = (text: string) => text.replace(/\s+/g, ' ');

  it.each(['waiting', 'done', 'passed'] as const)(
    'quiz not passed, a host asked (%s): the quiz is the step to do',
    async (step) => {
      const { get } = await setup({
        attended: 3,
        passed: false,
        feedback: async () => ({ step, eventTitle: 'Sample noodle night' }),
      });
      const { text } = await get('/path');
      const [attend, quiz, cohost, , request] = steps(text);
      expect(attend).toContain('Done');
      expect(quiz).toContain('Now');
      expect(quiz).not.toContain('Not needed');
      expect(cohost).toContain('Done');
      expect(request).toContain('Later');
      expect(request).not.toContain('Now');
      expect(request).not.toContain('Open');
      expect(currentStep(text)).toContain('Read the guide and pass the quiz');
      const page = squashed(text);
      expect(page).not.toContain('You can plan your own event now');
      expect(page).not.toContain("You don't have to wait");
      expect(page).not.toContain('Pick a date');
      expect(page).not.toContain('/host/create');
      // Home's card promises no more than the page does.
      const home = (await get('')).text.replace(/\s+/g, ' ');
      expect(home).not.toContain('You can plan your own event now');
      expect(home).not.toContain("You don't have to wait");
      expect(home).not.toContain('Pick a date');
      expect(home).not.toContain('/host/create');
    },
  );

  it('one event attended, the answer in: attending is the step to do', async () => {
    const { get } = await setup({
      attended: 1,
      passed: true,
      feedback: async () => ({ step: 'done' }),
    });
    const { text } = await get('/path');
    const [attend, quiz, cohost, feedback, request] = steps(text);
    expect(attend).toContain('1 of 3');
    expect(attend).toContain('Now');
    expect(attend).not.toContain('Not needed');
    expect(quiz).toContain('Done');
    expect(cohost).toContain('Done');
    expect(feedback).toContain('Done');
    expect(request).toContain('Later');
    expect(currentStep(text)).toContain('Attend 3 events');
    const page = squashed(text);
    expect(page).not.toContain('Pick a date');
    expect(page).not.toContain('/host/create');
    // Home's card agrees.
    expect(currentStep((await get('')).text)).toContain('Attend 3 events');
  });

  it('says so when a step it needs cannot be read, with nothing promised', async () => {
    const { get } = await setup({
      attended: 3,
      passed: async () => {
        throw new Error('db');
      },
      feedback: async () => ({ step: 'waiting' }),
    });
    const { text } = await get('/path');
    const [, quiz, , , request] = steps(text);
    expect(quiz).toContain('Not available');
    expect(request).not.toContain('Open');
    expect(squashed(text)).not.toContain('You can plan your own event now');
    // The quiz could not be read, not failed: step 5 does not say it is owed.
    expect(request).toContain("We can't check this right now.");
    expect(request).not.toContain('Finish the steps');
    // Home's card promises no more than the page does.
    const home = (await get('')).text.replace(/\s+/g, ' ');
    expect(home).not.toContain('You can plan your own event now');
    expect(home).not.toContain("You don't have to wait");
    expect(home).not.toContain('Pick a date');
    expect(home).not.toContain('/host/create');
  });

  it('Home says a member who may plan does not have to wait, and nobody else', async () => {
    const waiting = async () => ({ step: 'waiting' as const });
    const may = await setup({ attended: 3, passed: true, feedback: waiting });
    const card = squashed((await may.get('')).text);
    expect(card).toContain("You don't have to wait.");
    expect(card).toContain('You can plan your own event now.');
    expect(card).toContain('/host/create');
    const owes = await setup({ attended: 2, passed: true, feedback: waiting });
    const not = squashed((await owes.get('')).text);
    expect(not).not.toContain('You can plan your own event now');
    expect(not).not.toContain('/host/create');
  });

  it.each([
    [
      'the quiz cannot be read',
      { attended: 3, passed: down, step: 'done' as const },
    ],
    [
      'the events cannot be read',
      { attended: down, passed: true, step: 'passed' as const },
    ],
  ])('step 5 says it cannot check when %s', async (_what, o) => {
    const { get } = await setup({
      attended: o.attended,
      passed: o.passed,
      feedback: async () => ({ step: o.step }),
    });
    const request = steps((await get('/path')).text)[4];
    expect(request).toContain('Later');
    expect(request).toContain("We can't check this right now.");
    expect(request).not.toContain('Finish the steps');
    expect(request).not.toContain('after you co-host');
  });

  it("step 5 says it cannot check when the host's answer cannot be read", async () => {
    const { get } = await setup({ attended: 3, passed: true, feedback: down });
    const request = steps((await get('/path')).text)[4];
    expect(request).toContain("We can't check this right now.");
    expect(request).not.toContain('after you co-host');
  });

  it('step 3 gives the quiz as its reason only when the quiz is what it waits for', async () => {
    const cohost = async (o: Parameters<typeof setup>[0]) =>
      steps((await (await setup(o)).get('/path')).text)[2];
    // Quiz owed.
    expect(await cohost({ attended: 3, passed: false })).toContain(
      'Opens after you pass the quiz.',
    );
    // Quiz passed, attendance owed: step 2 says Done, so not the quiz.
    const owes = await cohost({ attended: 1, passed: true });
    expect(owes).toContain('Finish the steps before this one first.');
    expect(owes).not.toContain('pass the quiz');
    // Quiz unread: not said to be owed.
    const unread = await cohost({ attended: 3, passed: down });
    expect(unread).toContain("We can't check this right now.");
    expect(unread).not.toContain('pass the quiz');
    // Quiz passed, attendance unread.
    const noCount = await cohost({ attended: down, passed: true });
    expect(noCount).toContain("We can't check this right now.");
    expect(noCount).not.toContain('Finish the steps');
  });

  it('a host keeps every promise as before', async () => {
    const { get } = await setup({
      who: hostWith(),
      attended: 0,
      passed: false,
      feedback: async () => ({ step: 'waiting' }),
    });
    const { text } = await get('/path');
    const [attend, quiz, , , request] = steps(text);
    expect(attend).toContain('Not needed');
    expect(quiz).toContain('Not needed');
    expect(request).toContain('Open');
    expect(squashed(text)).toContain('You can plan your own event now');
  });
});

describe("Home's card and the page agree on the way to their own event", () => {
  const squashed = (text: string) => text.replace(/\s+/g, ' ');
  const BUTTON =
    /<a class="button" href="\/host\/create" ?>Host an event<\/a ?>/;

  it.each([
    [
      'a member past the three steps, host answered',
      {
        attended: 3,
        passed: true,
        feedback: async () => ({ step: 'done' as const }),
      },
      true,
    ],
    [
      'a member past the three steps, host still asked',
      {
        attended: 3,
        passed: true,
        feedback: async () => ({ step: 'waiting' as const }),
      },
      true,
    ],
    [
      'a member who still owes the quiz',
      {
        attended: 3,
        passed: false,
        feedback: async () => ({ step: 'done' as const }),
      },
      false,
    ],
    ['a member nobody was asked about', { attended: 3, passed: true }, false],
    [
      'a member whose quiz cannot be read',
      {
        attended: 3,
        passed: async () => {
          throw new Error('db');
        },
        feedback: async () => ({ step: 'done' as const }),
      },
      false,
    ],
    ['a host', { who: hostWith() }, true],
  ])('%s', async (_who, options, shown) => {
    const { get } = await setup(options);
    const home = squashed((await get('')).text);
    const page = squashed((await get('/path')).text);
    expect(BUTTON.test(page)).toBe(shown);
    expect(BUTTON.test(home)).toBe(shown);
    expect(home.includes('/host/create')).toBe(page.includes('/host/create'));
  });
});
