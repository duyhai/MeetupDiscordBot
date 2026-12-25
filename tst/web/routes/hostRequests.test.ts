import dayjs from 'dayjs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ExistingEvent,
  PUBLISH_FAILURES,
  PublishOutcome,
} from '../../../src/lib/hosts/publishRequest.js';
import type { AccountIds } from '../../../src/lib/hosts/accountIds.js';
import { NewHosts } from '../../../src/lib/hostingPath/newHost.js';
import type {
  FeedbackAsk,
  PostgresFeedbackRepository,
} from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { memoryFeedbackStore } from '../../lib/hostingPath/feedbackFakes.js';
import { DISCORD_RESULT_MESSAGES } from '../../../src/lib/hosts/discordRequests.js';
import { ChecklistKey } from '../../../src/lib/hosts/reviewChecklist.js';
import { EventRequest } from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { COUNT_READ_LIMIT } from '../../../src/web/menuCounts.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  HOST_REQUEST_RESULT_MESSAGES,
  requestCard,
} from '../../../src/web/routes/hostRequests.js';
import { FILTER_RESET_SCRIPT } from '../../../src/web/routes/hostRequestsScript.js';
import { tz } from '../../../src/util/timezone.js';
import {
  Client,
  ORIGIN,
  USER,
  closeServers,
  makeApp,
  signIn,
} from '../dashboardHarness.js';
import {
  GUEST_HOST_EVENT_DESCRIPTION,
  createEventTemplate,
} from '../../../src/templates/createEventTemplate.js';
import {
  PAGE_NOW,
  eventRequestRow,
  fakeBans,
  fakeEventRequests,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSuspensions,
  suspensionRow,
} from './pageFakes.js';

afterEach(() => {
  vi.restoreAllMocks();
  return closeServers();
});

const QUEUE = '/dashboard/hosts/requests';
const HOSTILE = '<script>alert(1)</script>"><img src=x>';
const BOUNDED: unknown = expect.objectContaining({
  lockTimeoutMs: expect.any(Number) as unknown,
});

async function tokenOf(req: Client, cookie: string): Promise<string> {
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const match = /name="_csrf" value="([^"]+)"/.exec(home.text);
  if (!match) {
    throw new Error('home page has no CSRF field');
  }
  return match[1];
}

async function setup(
  options: {
    leader?: boolean | Error;
    rows?: EventRequest[];
    publish?: (
      id: string,
      version: number,
      actor: string,
    ) => Promise<PublishOutcome>;
    existing?: ExistingEvent | Error | 'never';
    /** How far the page clock jumps once Meetup has answered the check. */
    clockJumpAfterCheckMs?: number;
    /** The hosted-count reader's answer; absent: no reader. */
    hosted?: Map<string, number> | Error;
    /** The New host reader's answer; 'off': the feature is off. Absent: no reader. */
    newHosts?: NewHosts | Error | 'off';
    /** What was asked about people; an Error: the store is down. Absent: no store. */
    feedback?: Partial<FeedbackAsk>[] | Error;
    /** The viewer's linked Meetup id; null: none linked; an Error: it cannot be read. Absent: no reader. */
    viewerMeetupId?: string | Error | null;
    /** Meetup and Discord ids with an active ban; an Error: bans cannot be read. */
    banned?: string[] | Error;
    /** Live suspension records, by Meetup id: first day and length. */
    suspended?: Record<string, [string, number]>;
  } = {},
) {
  let clock = PAGE_NOW.getTime();
  const now = () => new Date(clock);
  const store = fakeEventRequests(options.rows ?? [eventRequestRow()]);
  const isLeadership = vi.fn<(id: string) => Promise<boolean>>(async () => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    return options.leader ?? true;
  });
  const publishRequest = vi.fn(
    options.publish ??
      (async (): Promise<PublishOutcome> => ({
        code: 'published',
        request: eventRequestRow({ status: 'published' }),
      })),
  );
  const audit = vi.fn().mockResolvedValue(true);
  const findExistingEvent = vi.fn(
    async (_request: EventRequest): Promise<ExistingEvent | undefined> => {
      if (options.existing instanceof Error) {
        throw options.existing;
      }
      if (options.existing === 'never') {
        // Meetup never answers.
        return new Promise<undefined>(() => undefined);
      }
      clock += options.clockJumpAfterCheckMs ?? 0;
      return options.existing;
    },
  );
  const hostedCounts = vi.fn(async (_ids: string[]) => {
    if (options.hosted instanceof Error) {
      throw options.hosted;
    }
    return options.hosted ?? new Map<string, number>();
  });
  const newHosts = vi.fn(async (_ids: string[]) => {
    if (options.newHosts instanceof Error) {
      throw options.newHosts;
    }
    return options.newHosts === 'off' ? undefined : options.newHosts;
  });
  const memory = memoryFeedbackStore(
    new Date('2026-12-01T00:00:00Z'),
    options.feedback instanceof Error ? [] : (options.feedback ?? []),
  );
  const about = vi.spyOn(memory.store, 'about');
  const feedback = vi.fn(
    async (): Promise<
      Pick<PostgresFeedbackRepository, 'about' | 'add' | 'askAgain'>
    > => {
      if (options.feedback instanceof Error) {
        throw options.feedback;
      }
      return memory.store;
    },
  );
  const viewerMeetupId = vi.fn(async (_discordUserId: string) => {
    if (options.viewerMeetupId instanceof Error) {
      throw options.viewerMeetupId;
    }
    return options.viewerMeetupId ?? undefined;
  });
  const bannedAmong = vi.fn(
    async ({ meetupIds, discordIds }: AccountIds): Promise<AccountIds> => {
      const { banned = [] } = options;
      if (banned instanceof Error) {
        throw banned;
      }
      return {
        meetupIds: banned.filter((id) => meetupIds.includes(id)),
        discordIds: banned.filter((id) => discordIds.includes(id)),
      };
    },
  );
  const listByMemberIds = vi.fn(async (ids: string[]) =>
    Object.entries(options.suspended ?? {})
      .filter(([id]) => ids.includes(id))
      .map(([memberId, [day, durationDays]]) =>
        suspensionRow({
          memberId,
          suspendedAt: new Date(`${day}T00:00:00Z`),
          durationDays,
        }),
      ),
  );
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership,
          audit,
          eventRequests: async () => store,
          publishRequest,
          findExistingEvent,
          denyCheckDeadlineMs: 30,
          now,
          bans: async () => ({ ...fakeBans(), bannedAmong }),
          suspensions: async () => ({
            ...fakeSuspensions({}),
            listByMemberIds,
          }),
          ...(options.hosted === undefined ? {} : { hostedCounts }),
          ...(options.newHosts === undefined ? {} : { newHosts }),
          ...(options.feedback === undefined ? {} : { feedback }),
          ...(options.viewerMeetupId === undefined ? {} : { viewerMeetupId }),
        }),
      }),
  });
  const cookie = await signIn(req);
  const token = await tokenOf(req, cookie);
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (path: string, body: Record<string, string | string[]> = {}) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  return {
    store,
    isLeadership,
    publishRequest,
    findExistingEvent,
    audit,
    feedback,
    about,
    asks: memory.rows,
    hostedCounts,
    newHosts,
    bannedAmong,
    listByMemberIds,
    get,
    post,
  };
}

describe('host request queue', () => {
  it('lists waiting requests with the leader’s buttons, escaped', async () => {
    const { get } = await setup({
      rows: [eventRequestRow({ title: HOSTILE, hostName: HOSTILE })],
    });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).not.toContain('<img src=x>');
    expect(res.text).toContain('Waiting (1)');
    expect(res.text).toContain('Approve and publish');
    expect(res.text).toContain(`action="${QUEUE}/1/deny"`);
    expect(res.text).toContain('name="version" value="1"');
    expect(res.text).toContain('aria-current="page">Requests');
    // The Dashboard button's #request-<id> lands on the card.
    expect(res.text).toContain(
      '<span class="req-target" id="request-1"></span>',
    );
  });

  it('Approve and Deny each open a pop-up; no checklist, nothing inline', async () => {
    const { get } = await setup();
    const res = await get(QUEUE);
    const approve = res.text.slice(
      res.text.indexOf(`action="${QUEUE}/1/approve"`),
      res.text.indexOf(`action="${QUEUE}/1/deny"`),
    );
    expect(approve).toContain('Approve and publish</button>');
    expect(approve).not.toContain('type="checkbox"');
    expect(res.text).not.toContain('Starts 7 or more days out');
    // Each form is inside a kit modal: a details[data-modal] with a dialog.
    const modals = res.text.match(/<details class="ui-modal" data-modal>/g);
    expect(modals).toHaveLength(2);
    expect(res.text).toMatch(
      /<summary class="button">Approve<\/summary>\s*<dialog/,
    );
    expect(res.text).toMatch(
      /<summary class="button danger">Deny<\/summary>\s*<dialog/,
    );
    const deny = res.text.slice(res.text.indexOf(`action="${QUEUE}/1/deny"`));
    expect(deny.indexOf('Reason (the host sees it)')).toBeGreaterThan(-1);
    // Staff know where their words go before they write them.
    expect(res.text.replace(/\s+/g, ' ')).toContain(
      'The host sees the reason on their dashboard, and may also get it as a private Discord message. ' +
        "The request's Discord post shows it too, if there is one. Nothing is created on Meetup.",
    );
    expect(HOST_REQUEST_RESULT_MESSAGES.denied).toBe(
      'Denied. The host sees your reason on their dashboard, and may also get it as a private Discord message.',
    );
    expect(DISCORD_RESULT_MESSAGES('').denied).toBe(
      `❌ ${HOST_REQUEST_RESULT_MESSAGES.denied}`,
    );
    expect(deny.indexOf('Reason (the host sees it)')).toBeLessThan(
      deny.indexOf('</dialog>'),
    );
  });

  it('the card shows what the Discord post does: host links, Meetup id, Discord, hosted count, tip', async () => {
    const { get, hostedCounts } = await setup({
      rows: [
        eventRequestRow({
          meetupMemberId: '424242',
          discordUserId: '123456789012345678',
          description: `💡 Host Tip: Bring snacks 💡\n\n${GUEST_HOST_EVENT_DESCRIPTION}`,
        }),
      ],
      hosted: new Map([['424242', 7]]),
    });
    const res = await get(QUEUE);
    expect(hostedCounts).toHaveBeenCalledWith(['424242']);
    expect(res.text).toContain('href="https://www.meetup.com/members/424242/"');
    expect(res.text).toContain('Meetup ID\n    424242');
    expect(res.text).toContain(
      'href="https://discord.com/users/123456789012345678"',
    );
    expect(res.text).toContain('7 events hosted before');
    expect(res.text).toMatch(
      /href="\/dashboard\/[^"]*424242[^"]*">No-show history/,
    );
    expect(res.text).toContain('Host Tip: <bdi>Bring snacks</bdi>');
  });

  it('the Approve pop-up names the title tag the host’s tier publishes with', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({ id: '1', title: 'Regular one' }),
        eventRequestRow({ id: '2', title: 'Promoted one', tier: 'promoted' }),
      ],
    });
    const res = await get(QUEUE);
    const tipOf = (title: string) => {
      const at = res.text.indexOf(`Publishes <strong><bdi>${title}</bdi>`);
      return res.text.slice(at, res.text.indexOf('</p>', at));
    };
    expect(tipOf('Regular one')).toContain('"[Guest Host] …"');
    expect(tipOf('Promoted one')).toContain('"[Community Host] …"');
    expect(res.text).toContain('Discord post shows it too');
  });

  it('a host whose count did not come back says so; decided cards ask for none', async () => {
    const { get, hostedCounts } = await setup({
      rows: [
        eventRequestRow({ id: '1', meetupMemberId: '11' }),
        eventRequestRow({ id: '2', meetupMemberId: '22', status: 'published' }),
      ],
      hosted: new Map(),
    });
    const res = await get(QUEUE);
    expect(hostedCounts).toHaveBeenCalledWith(['11']);
    expect(res.text).toContain('hosted count unavailable');
    expect(res.text.match(/hosted count unavailable/g)).toHaveLength(1);
    // A decided card asks for no count, and leaves no empty separator.
    expect(res.text).not.toMatch(/·\s*·/);
  });

  it('a hosted-count reader that throws still renders the queue', async () => {
    const { get } = await setup({ hosted: new Error('meetup down') });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).toContain('hosted count unavailable');
  });

  it('a decided card shows what the reviewer confirmed, or that nothing was ticked', async () => {
    const rows = [
      eventRequestRow({ id: '1', status: 'published', title: 'Ticked' }),
      eventRequestRow({ id: '2', status: 'published', title: 'Blank' }),
      eventRequestRow({ id: '3', status: 'published', title: 'Discord' }),
    ];
    const { get, store } = await setup({ rows });
    store.reviewChecklists = vi.fn(
      async () =>
        new Map<string, ChecklistKey[]>([
          ['1', ['location', 'content']],
          ['2', []],
        ]),
    );
    const res = await get(QUEUE);
    expect(store.reviewChecklists).toHaveBeenCalledWith(['1', '2', '3']);
    const card = (title: string) => {
      const at = res.text.indexOf(`<h3><bdi>${title}</bdi></h3>`);
      const next = res.text.indexOf('<h3>', at + 1);
      return res.text.slice(at, next === -1 ? undefined : next);
    };
    expect(card('Ticked')).toMatch(
      /Reviewer confirmed: Exact location in the title · Title and description reasonable/,
    );
    expect(card('Blank')).toContain('Reviewer checklist: nothing ticked.');
    expect(card('Discord')).not.toContain('Reviewer');
  });

  it('a checklist read failing hides the checklists only', async () => {
    const { get, store } = await setup({
      rows: [eventRequestRow({ status: 'published' })],
    });
    store.reviewChecklists = vi.fn(async () => {
      throw new Error('pg down');
    });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Reviewer');
  });

  it('a Moderator sees the queue without buttons', async () => {
    const { get } = await setup({ leader: false });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).toContain(
      'Only the 1.5 Leadership Team can approve or deny.',
    );
    expect(res.text).not.toContain('Approve and publish');
  });

  it('shows failed and long-stuck requests with Retry, but not a fresh publish', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '2',
          status: 'failed',
          failure: 'Meetup did not create the event.',
        }),
        eventRequestRow({
          id: '3',
          status: 'publishing',
          updatedAt: new Date(PAGE_NOW.getTime() - 11 * 60_000),
        }),
        eventRequestRow({ id: '4', status: 'publishing', updatedAt: PAGE_NOW }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain('Needs attention (3)');
    expect(res.text).toContain(`action="${QUEUE}/2/retry"`);
    expect(res.text).toContain(`action="${QUEUE}/3/retry"`);
    expect(res.text).not.toContain(`action="${QUEUE}/4/retry"`);
  });

  it('a failed request with no event can be denied; one with an event cannot', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '2',
          status: 'failed',
          failure: PUBLISH_FAILURES.notAHost,
        }),
        eventRequestRow({
          id: '3',
          status: 'failed',
          failure: 'RSVPs not applied.',
          meetupEventId: '317000001',
          eventUrl: 'https://www.meetup.com/1-5genasians/events/317000001/',
        }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain(`action="${QUEUE}/2/deny"`);
    expect(res.text).toContain(`action="${QUEUE}/2/retry"`);
    expect(res.text).not.toContain(`action="${QUEUE}/3/deny"`);
    expect(res.text).toContain(`action="${QUEUE}/3/retry"`);
  });

  it('a failed request with its event recorded offers Mark resolved, not Deny', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '2',
          status: 'failed',
          failure: PUBLISH_FAILURES.rsvp('https://www.meetup.com/x/events/1/'),
          meetupEventId: '317000001',
        }),
        eventRequestRow({ id: '3', status: 'failed', failure: 'No host.' }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain(`action="${QUEUE}/2/resolve"`);
    expect(res.text).not.toContain(`action="${QUEUE}/2/deny"`);
    expect(res.text).not.toContain(`action="${QUEUE}/3/resolve"`);
  });

  it('a failed request past its start with no event offers Deny, not Retry', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '2',
          status: 'failed',
          startLocal: '2026-10-05T09:00',
          failure: PUBLISH_FAILURES.startPassed,
        }),
        // Stuck: Retry is how it leaves 'publishing', even past its start.
        eventRequestRow({
          id: '3',
          status: 'publishing',
          startLocal: '2026-10-05T09:00',
          updatedAt: new Date(PAGE_NOW.getTime() - 11 * 60_000),
        }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).not.toContain(`action="${QUEUE}/2/retry"`);
    expect(res.text).toContain(`action="${QUEUE}/2/deny"`);
    expect(res.text).toContain('so Retry can');
    expect(res.text).toContain(`action="${QUEUE}/3/retry"`);
  });

  it('a waiting request whose start has passed offers only Deny', async () => {
    const { get } = await setup({
      rows: [eventRequestRow({ startLocal: '2026-10-05T09:00' })],
    });
    const res = await get(QUEUE);
    expect(res.text).not.toContain(`action="${QUEUE}/1/approve"`);
    expect(res.text).toContain(`action="${QUEUE}/1/deny"`);
    expect(res.text).toContain('The start time has passed');
  });

  it('a card shows the limits and description it would publish, marking changes', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '1',
          description: `Bring snacks.\n${HOSTILE}`,
          rsvpLimit: 500,
          guestLimit: 1,
        }),
        eventRequestRow({
          id: '2',
          description: `💡 Host Tip: Start small 💡\n\n${GUEST_HOST_EVENT_DESCRIPTION}`,
        }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain('<strong>RSVP limit 500</strong> (default 12)');
    expect(res.text).toContain('Custom description');
    expect(res.text).toContain('Custom limits');
    expect(res.text).toContain('Description: written by the host');
    expect(res.text).toContain('Bring snacks.');
    expect(res.text).not.toContain('<script>alert');
    // The second: the standard description with a tip, default limits.
    expect(res.text).toContain('Description: the standard one');
    expect(res.text.match(/Custom description/g)).toHaveLength(1);
  });

  it('a copy’s card shows the venue, directions, photo and copied description', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          id: '1',
          kind: 'copy',
          sourceEventId: '311111111',
          description: 'Meet at the trailhead.',
          venueId: '27000001',
          howToFindUs: HOSTILE,
          featuredPhotoId: 520000001,
        }),
        eventRequestRow({
          id: '2',
          kind: 'copy',
          sourceEventId: '311111112',
          venueId: null,
          howToFindUs: null,
          featuredPhotoId: null,
        }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain('Meetup venue 27000001');
    expect(res.text).toContain('Meetup photo 520000001');
    expect(res.text).toContain('none (online, or none set)');
    expect(res.text).toContain('Photo: none');
    expect(res.text).toContain("Description from the host's event");
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).not.toContain('<img src=x>');
  });

  it('a copy with the group’s photo says so, not a bare photo id', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({
          kind: 'copy',
          sourceEventId: '311111111',
          featuredPhotoId: createEventTemplate.featuredPhotoId ?? null,
        }),
      ],
    });
    const res = await get(QUEUE);
    expect(res.text).toContain('Photo: the group&#39;s standard photo');
    expect(res.text).not.toContain('Meetup photo');
  });

  it('a store outage is a 503', async () => {
    const { get } = await setup();
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    const down = await setup({ rows: [] });
    vi.mocked(down.store.listByStatus).mockRejectedValue(new Error('pg down'));
    expect((await down.get(QUEUE)).status).toBe(503);
  });
});

describe('queue status filter', () => {
  const MIXED = [
    eventRequestRow({ id: '1', title: 'Waiting one' }),
    eventRequestRow({ id: '2', title: 'Waiting two' }),
    eventRequestRow({
      id: '3',
      title: 'Denied one',
      status: 'denied',
      denyReason: 'Too soon',
    }),
    eventRequestRow({
      id: '4',
      title: 'Denied two',
      status: 'denied',
      denyReason: 'Too late',
    }),
    eventRequestRow({ id: '5', title: 'Published one', status: 'published' }),
    eventRequestRow({
      id: '6',
      title: 'Failed one',
      status: 'failed',
      failure: 'Meetup said no',
    }),
  ];

  const EMOJI = {
    pending: '⏳',
    publishing: '📤',
    published: '✅',
    failed: '⚠️',
    denied: '🚫',
  };
  const NAMES = {
    pending: 'Waiting',
    publishing: 'Publishing',
    published: 'Published',
    failed: 'Failed',
    denied: 'Denied',
  };
  type Status = keyof typeof EMOJI;
  const oneLine = (text: string) => text.replace(/\s+/g, ' ');
  /** The drop-down's options as [value, spoken words, shown words, selected]. */
  const options = (text: string) =>
    [
      ...text.matchAll(
        /<option\s+value="([^"]*)"\s+aria-label="([^"]*)"(\s+selected)?\s*>([^<]*)<\/option\s*>/g,
      ),
    ].map(([, value, spoken, on, shown]) => [
      value,
      spoken,
      shown.trim(),
      on !== undefined,
    ]);
  const selected = (text: string) =>
    options(text)
      .filter((o) => o[3])
      .map((o) => o[0]);
  /** The line under the drop-down, as its links' [address, words]. */
  const alsoLine = (text: string) => {
    const line = /<p class="also-open">([\s\S]*?)<\/p>/.exec(text)?.[1] ?? '';
    return [...line.matchAll(/<a href="([^"]*)"\s*>([\s\S]*?)<\/a\s*>/g)].map(
      ([, to, words]) => [
        to,
        words
          .replace(/<[^>]*>/g, '')
          .replace(/\s+/g, ' ')
          .trim(),
      ],
    );
  };

  it('a denied card wears the attention badge, its emoji hidden from screen readers', async () => {
    const { get } = await setup({ rows: MIXED });
    const res = await get(`${QUEUE}?status=denied`);
    expect(oneLine(res.text)).toContain(
      '<span class="badge attn"><span aria-hidden="true">🚫</span> Denied</span>',
    );
    expect(res.text).not.toContain('badge neutral">Denied');
  });

  it('one drop-down carries every status with its emoji and count, on a plain form', async () => {
    const { get } = await setup({ rows: MIXED });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(options(res.text)).toEqual([
      ['', 'All', '📋 All', true],
      ['pending', 'Waiting (2)', '⏳ Waiting (2)', false],
      ['publishing', 'Publishing (0)', '📤 Publishing (0)', false],
      ['published', 'Published (1)', '✅ Published (1)', false],
      ['failed', 'Failed (1)', '⚠️ Failed (1)', false],
      ['denied', 'Denied (2)', '🚫 Denied (2)', false],
    ]);
    const form = /<form[^>]*class="filters pick"[\s\S]*?<\/form>/.exec(
      res.text,
    )?.[0];
    expect(form).toContain('method="get"');
    expect(form).toContain(`action="${QUEUE}"`);
    expect(form).toMatch(/<label\s*>Show\s*<select name="status"/);
    expect(form).toMatch(/<button type="submit"[^>]*>Show<\/button>/);
    expect(res.text).not.toContain('class="status-filter"');
  });

  it.each(Object.keys(EMOJI) as Status[])(
    '%s: the drop-down, the list heading and the card say the same emoji and word',
    async (status) => {
      const { get } = await setup({
        rows: [eventRequestRow({ id: '9', status })],
      });
      const text = oneLine((await get(`${QUEUE}?status=${status}`)).text);
      const mark = `<span aria-hidden="true">${EMOJI[status]}</span> ${NAMES[status]}`;
      expect(selected(text)).toEqual([status]);
      expect(options(text).find((o) => o[3])?.[2]).toBe(
        `${EMOJI[status]} ${NAMES[status]} (1)`,
      );
      expect(text).toContain(`<h2>${mark} (1)</h2>`);
      expect(text).toMatch(
        new RegExp(`<span class="badge (attn|ok|info)">${mark}</span>`),
      );
    },
  );

  it('waiting and failed requests stay in sight while another status is shown', async () => {
    const { get } = await setup({ rows: MIXED });
    const waiting = [`${QUEUE}?status=pending`, '⏳ Waiting (2)'];
    const failed = [`${QUEUE}?status=failed`, '⚠️ Failed (1)'];
    const line = async (query: string) =>
      alsoLine((await get(QUEUE + query)).text);
    expect(await line('?status=denied')).toEqual([waiting, failed]);
    expect(await line('?status=published')).toEqual([waiting, failed]);
    expect(await line('?status=pending')).toEqual([failed]);
    expect(await line('?status=failed')).toEqual([waiting]);
    expect(await line('?status=publishing')).toEqual([waiting, failed]);
    // All opens on the waiting list itself; the failed ones sit further down.
    expect(await line('')).toEqual([failed]);
  });

  const minutesAgo = (n: number) => new Date(PAGE_NOW.getTime() - n * 60_000);
  const STUCK = eventRequestRow({
    id: '7',
    title: 'Stuck one',
    status: 'publishing',
    updatedAt: minutesAgo(11),
  });
  const PUBLISHING_NOW = eventRequestRow({
    id: '8',
    title: 'Publishing now',
    status: 'publishing',
    updatedAt: minutesAgo(1),
  });

  it('a stuck publish is named there too, wherever Publishing is not what is shown', async () => {
    const { get } = await setup({ rows: [...MIXED, STUCK, PUBLISHING_NOW] });
    const waiting = [`${QUEUE}?status=pending`, '⏳ Waiting (2)'];
    const failed = [`${QUEUE}?status=failed`, '⚠️ Failed (1)'];
    // One of the two is stuck: only that one counts here.
    const stuck = [`${QUEUE}?status=publishing`, '📤 Publishing, stuck (1)'];
    const line = async (query: string) =>
      alsoLine((await get(QUEUE + query)).text);
    expect(await line('')).toEqual([failed, stuck]);
    expect(await line('?status=pending')).toEqual([failed, stuck]);
    expect(await line('?status=denied')).toEqual([waiting, failed, stuck]);
    expect(await line('?status=published')).toEqual([waiting, failed, stuck]);
    expect(await line('?status=failed')).toEqual([waiting, stuck]);
    expect(await line('?status=publishing')).toEqual([waiting, failed]);
  });

  it('a publish that is simply under way is not named', async () => {
    const { get } = await setup({ rows: [PUBLISHING_NOW] });
    for (const query of ['', '?status=denied', '?status=publishing']) {
      // eslint-disable-next-line no-await-in-loop
      expect(alsoLine((await get(QUEUE + query)).text), query).toEqual([]);
    }
  });

  it('when the stuck ones cannot be read, only their mention is missing', async () => {
    const { get, store } = await setup({ rows: [...MIXED, STUCK] });
    const answer = store.listByStatus.getMockImplementation();
    store.listByStatus.mockImplementation(async (statuses, limit, order) => {
      if (statuses.includes('publishing')) {
        throw new Error('pg down');
      }
      return answer?.(statuses, limit, order) ?? [];
    });
    const res = await get(`${QUEUE}?status=denied`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Denied (2)</h2>');
    expect(alsoLine(res.text)).toEqual([
      [`${QUEUE}?status=pending`, '⏳ Waiting (2)'],
      [`${QUEUE}?status=failed`, '⚠️ Failed (1)'],
    ]);
  });

  it.each([
    ['', ''],
    ['?status=failed', 'failed'],
  ])(
    'after Back the drop-down names the list on screen again (%s)',
    async (query, shown) => {
      const { get } = await setup({ rows: MIXED });
      const { text } = await get(QUEUE + query);
      // Enough for Chromium; WebKit puts the old choice back all the same.
      expect(text).toMatch(/<select name="status" autocomplete="off"\s*>/);
      const script = FILTER_RESET_SCRIPT.value;
      const nonce = /<script nonce="([^"]+)"/.exec(text)?.[1];
      expect(text).toContain(`<script nonce="${nonce}">${script}</script>`);
      const window = new JSDOM(text, { runScripts: 'outside-only' }).window as {
        document: { querySelector(selector: string): { value: string } };
        Event: new (type: string) => object;
        dispatchEvent(event: object): void;
        eval(code: string): unknown;
      };
      window.eval(script);
      const select = window.document.querySelector('select[name="status"]');
      select.value = 'denied';
      expect(select.value).toBe('denied');
      window.dispatchEvent(new window.Event('pageshow'));
      expect(select.value).toBe(shown);
    },
  );

  it('with nothing waiting or failed, or no counts, there is no such line', async () => {
    const calm = await setup({
      rows: [eventRequestRow({ id: '1', status: 'published' })],
    });
    expect((await calm.get(`${QUEUE}?status=denied`)).text).not.toContain(
      '<p class="also-open"',
    );
    const bare = await setup({ rows: MIXED });
    bare.store.countByStatus = undefined;
    expect((await bare.get(`${QUEUE}?status=denied`)).text).not.toContain(
      '<p class="also-open"',
    );
  });

  it('says the short version first and everything else under "How this works"', async () => {
    const { get } = await setup({ rows: MIXED });
    const { text } = await get(QUEUE);
    const plain = (part: string) =>
      part
        .replace(/<[^>]*>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const fold =
      /<details class="ui-collapsible"><summary>\s*<span class="ui-collapsible-title">How this works[\s\S]*?<\/details>/.exec(
        text,
      )?.[0] ?? '';
    expect(plain(text.replace(fold, ''))).toContain(
      'Events hosts asked for. Approving publishes the event on Meetup.',
    );
    expect(plain(fold)).toBe(
      'How this works Hosts ask for these events on the host dashboard. ' +
        'Approving publishes the event on Meetup with the organizer login, titled "[Guest Host] …". ' +
        'Community Hosts publish their own; theirs appear here only if publishing failed.',
    );
  });

  it('a filter lists only that status; decided ones newest first', async () => {
    const { get, store } = await setup({ rows: MIXED });
    const denied = await get(`${QUEUE}?status=denied`);
    expect(denied.status).toBe(200);
    expect(denied.text).toContain('Denied (2)</h2>');
    expect(denied.text).not.toContain('Waiting (2)</h2>');
    expect(denied.text).not.toContain('Recently decided');
    expect(denied.text).not.toContain('Waiting one');
    expect(denied.text).not.toContain('Published one');
    expect(denied.text.indexOf('Denied two')).toBeLessThan(
      denied.text.indexOf('Denied one'),
    );
    expect(store.listByStatus).toHaveBeenLastCalledWith(
      ['denied'],
      expect.any(Number),
      'newest',
    );

    const waiting = await get(`${QUEUE}?status=pending`);
    expect(waiting.text).toContain('Waiting (2)</h2>');
    expect(waiting.text.indexOf('Waiting one')).toBeLessThan(
      waiting.text.indexOf('Waiting two'),
    );
    expect(store.listByStatus).toHaveBeenLastCalledWith(
      ['pending'],
      expect.any(Number),
      'oldest',
    );
    expect(waiting.text).toContain('Approve and publish');

    const publishing = await get(`${QUEUE}?status=publishing`);
    expect(publishing.text).toContain('No publishing requests.');
  });

  it('a status outside the table, or repeated, is the default view, not a 500', async () => {
    const { get, store } = await setup({ rows: MIXED });
    for (const bad of [
      '?status=bogus',
      '?status=',
      "?status=denied'%20OR%201=1",
      '?status=denied&status=pending',
      '?status[]=denied',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(`${QUEUE}${bad}`);
      expect(res.status, bad).toBe(200);
      expect(res.text, bad).toContain('Waiting (2)</h2>');
      expect(res.text, bad).toContain('Recently decided');
      expect(selected(res.text), bad).toEqual(['']);
    }
    for (const call of store.listByStatus.mock.calls) {
      expect(call[0].every((s) => typeof s === 'string')).toBe(true);
      expect(call[0]).not.toContain('bogus');
    }
  });

  it('a store without counts, or a count that fails, shows the drop-down without counts', async () => {
    const bare = await setup({ rows: MIXED });
    bare.store.countByStatus = undefined;
    const res = await bare.get(QUEUE);
    expect(res.status).toBe(200);
    expect(options(res.text)[5]).toEqual([
      'denied',
      'Denied',
      '🚫 Denied',
      false,
    ]);
    expect(res.text).not.toContain('Denied (2)');

    const down = await setup({ rows: MIXED });
    vi.mocked(down.store.countByStatus).mockRejectedValue(new Error('pg down'));
    const page = await down.get(QUEUE);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Waiting (2)</h2>');
    expect(options(page.text)[5][2]).toBe('🚫 Denied');
    expect(page.text).not.toContain('Denied (2)');
  });

  it('a count that fails while the lists are still loading is handled, not fatal', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { get, store } = await setup({ rows: MIXED });
      // The count rejects at once; the list answers later, so the await of
      // the count comes after its rejection.
      vi.mocked(store.countByStatus).mockRejectedValue(new Error('pg down'));
      const rows = MIXED.filter((r) => r.status === 'denied');
      vi.mocked(store.listByStatus).mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(rows), 50);
          }),
      );
      const page = await get(`${QUEUE}?status=denied`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('Denied (2)</h2>');
      // No counts in the drop-down: the count never arrived.
      expect(options(page.text)[1][2]).toBe('⏳ Waiting');
      expect(page.text).not.toContain('Waiting (2)');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('the filtered heading says "showing" when the page lists fewer than the count', async () => {
    const { get, store } = await setup({ rows: MIXED });
    vi.mocked(store.countByStatus).mockResolvedValue(
      new Map([
        ['denied', 250],
        ['pending', 2],
      ]),
    );
    const page = await get(`${QUEUE}?status=denied`);
    expect(page.text).toMatch(/Denied\s*\(showing 2 of 250\)\s*<\/h2>/);
    expect(options(page.text)[5][2]).toBe('🚫 Denied (250)');
  });
});

describe('queue actions', () => {
  it('approve publishes as the leader, from pending, and logs it', async () => {
    const { post, publishRequest, audit } = await setup();
    const res = await post(`${QUEUE}/1/approve`, { version: '1' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${QUEUE}?result=published`);
    expect(publishRequest).toHaveBeenCalledWith(
      '1',
      1,
      USER.id,
      ['pending'],
      {},
    );
    const entry = JSON.stringify(audit.mock.calls.at(-1)?.[0]);
    expect(entry).toContain('Host request approved');
    expect(entry).not.toMatch(/<@&|@everyone|@here/);
  });

  it('boxes from an old page are ignored: approval records no checklist', async () => {
    const { post, publishRequest } = await setup();
    const res = await post(`${QUEUE}/1/approve`, {
      version: '1',
      check: ['content', 'photo'],
    });
    expect(res.status).toBe(303);
    expect(publishRequest).toHaveBeenCalledWith(
      '1',
      1,
      USER.id,
      ['pending'],
      {},
    );
  });

  it('a second approval of the same version is a 409', async () => {
    const outcomes: PublishOutcome[] = [
      { code: 'published', request: eventRequestRow({ status: 'published' }) },
      { code: 'stale' },
    ];
    const { post, publishRequest } = await setup({
      publish: async () => Promise.resolve(outcomes.shift()),
    });
    expect((await post(`${QUEUE}/1/approve`, { version: '1' })).status).toBe(
      303,
    );
    const again = await post(`${QUEUE}/1/approve`, { version: '1' });
    expect(again.status).toBe(409);
    expect(again.text).toContain('Someone just acted on this request');
    expect(publishRequest).toHaveBeenCalledTimes(2);
  });

  it('retry publishes from failed or stuck', async () => {
    const { post, publishRequest } = await setup({
      rows: [eventRequestRow({ status: 'failed', version: 4 })],
    });
    await post(`${QUEUE}/1/retry`, { version: '4' });
    expect(publishRequest).toHaveBeenCalledWith(
      '1',
      4,
      USER.id,
      ['failed', 'publishing'],
      {},
    );
  });

  it('a failed publish says so', async () => {
    const { post } = await setup({
      publish: async () =>
        Promise.resolve({
          code: 'failed',
          request: eventRequestRow({ status: 'failed' }),
        }),
    });
    const res = await post(`${QUEUE}/1/approve`, { version: '1' });
    expect(res.headers.location).toBe(`${QUEUE}?result=failed`);
  });

  it('deny needs a reason, stores it and logs it', async () => {
    const { post, store, audit } = await setup();
    expect(
      (await post(`${QUEUE}/1/deny`, { version: '1' })).headers.location,
    ).toBe(`${QUEUE}?result=reason-required`);
    expect(
      (await post(`${QUEUE}/1/deny`, { version: '1', reason: 'x'.repeat(501) }))
        .headers.location,
    ).toBe(`${QUEUE}?result=reason-too-long`);
    const res = await post(`${QUEUE}/1/deny`, {
      version: '1',
      reason: '  Too close to the potluck  ',
    });
    expect(res.headers.location).toBe(`${QUEUE}?result=denied`);
    expect(store.deny).toHaveBeenLastCalledWith(
      '1',
      1,
      USER.id,
      'Too close to the potluck',
      BOUNDED,
    );
    expect(JSON.stringify(audit.mock.calls.at(-1)?.[0])).toContain(
      'Host request denied',
    );
    // Already denied: the same version is stale.
    expect(
      (await post(`${QUEUE}/1/deny`, { version: '1', reason: 'again' })).status,
    ).toBe(409);
  });

  it('counts a line break in a reason once, as the textarea does', async () => {
    const { post, store } = await setup();
    const reason = `${'x'.repeat(248)}\r\n${'y'.repeat(250)}`;
    const res = await post(`${QUEUE}/1/deny`, { version: '1', reason });
    expect(res.headers.location).toBe(`${QUEUE}?result=denied`);
    expect(store.deny).toHaveBeenLastCalledWith(
      '1',
      1,
      USER.id,
      `${'x'.repeat(248)}\n${'y'.repeat(250)}`,
      BOUNDED,
    );
  });

  it('deny of a failed request whose event is on Meetup is refused', async () => {
    const { post, store, findExistingEvent } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      existing: {
        id: '317000001',
        eventUrl: 'https://www.meetup.com/x/events/317000001/',
      },
    });
    const res = await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    expect(res.headers.location).toBe(`${QUEUE}?result=deny-event-exists`);
    expect(findExistingEvent).toHaveBeenCalledOnce();
    expect(store.deny).not.toHaveBeenCalled();
  });

  it('deny of a failed request is refused when Meetup cannot be asked', async () => {
    const { post, store } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      existing: new Error('meetup down'),
    });
    const res = await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    expect(res.headers.location).toBe(`${QUEUE}?result=deny-check-failed`);
    expect(store.deny).not.toHaveBeenCalled();
  });

  it('deny of a failed request is refused when Meetup answers too slowly, and never commits', async () => {
    const { post, store } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      existing: 'never',
    });
    const res = await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    expect(res.headers.location).toBe(`${QUEUE}?result=deny-check-failed`);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(store.deny).not.toHaveBeenCalled();
  });

  it('deny of a failed request with nothing on Meetup goes through', async () => {
    const { post, store } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
    });
    const res = await post(`${QUEUE}/1/deny`, {
      version: '3',
      reason: 'Pick a new date',
    });
    expect(res.headers.location).toBe(`${QUEUE}?result=denied`);
    expect(store.deny).toHaveBeenCalledWith(
      '1',
      3,
      USER.id,
      'Pick a new date',
      BOUNDED,
    );
  });

  it('a deny whose Meetup check used up the page’s time is never written', async () => {
    const { post, store, audit } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      clockJumpAfterCheckMs: 21_000,
    });
    const res = await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    expect(res.headers.location).toBe(`${QUEUE}?result=error`);
    expect(store.deny).not.toHaveBeenCalled();
    expect(JSON.stringify(audit.mock.calls)).not.toContain('denied');
  });

  it('the deny write never waits on a lock longer than the usual 15 s', async () => {
    const { post, store } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
    });
    await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    // All 20 s of the page are left, but the bound stays at 15 s.
    expect(store.deny.mock.calls[0]?.[4]?.lockTimeoutMs).toBe(15_000);
  });

  it('the deny write gets only the page’s remaining time as its lock timeout', async () => {
    const { post, store } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      clockJumpAfterCheckMs: 15_000,
    });
    await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    const options = store.deny.mock.calls[0]?.[4];
    // 20 s page deadline, 15 s gone: at most 5 s, and at least 1 ms.
    expect(options?.lockTimeoutMs).toBeGreaterThanOrEqual(1);
    expect(options?.lockTimeoutMs).toBeLessThanOrEqual(5_000);
  });

  it('a deny write that lands after the page gave up says so, and is logged when it lands', async () => {
    const { post, store, audit } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 3,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ],
      // 10 ms of the page's 20 s left after the Meetup check.
      clockJumpAfterCheckMs: 19_990,
    });
    store.deny.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(eventRequestRow({ status: 'denied', version: 4 }));
          }, 80);
        }),
    );
    const res = await post(`${QUEUE}/1/deny`, { version: '3', reason: 'No' });
    expect(res.headers.location).toBe(`${QUEUE}?result=deny-slow`);
    await vi.waitFor(() => {
      expect(JSON.stringify(audit.mock.calls)).toContain(
        'saved after the page timed out',
      );
    });
  });

  it('deny of a waiting request does not ask Meetup', async () => {
    const { post, findExistingEvent } = await setup();
    await post(`${QUEUE}/1/deny`, { version: '1', reason: 'No' });
    expect(findExistingEvent).not.toHaveBeenCalled();
  });

  it('Mark resolved publishes a failed request with its event, and logs it', async () => {
    const { post, store, audit } = await setup({
      rows: [
        eventRequestRow({
          status: 'failed',
          version: 5,
          failure: 'RSVPs not applied.',
          meetupEventId: '317000001',
          title: '**bold** [Free](https://evil.example) @everyone',
        }),
      ],
    });
    const res = await post(`${QUEUE}/1/resolve`, { version: '5' });
    expect(res.headers.location).toBe(`${QUEUE}?result=resolved`);
    expect(store.resolve).toHaveBeenCalledWith('1', 5, USER.id);
    const entry = JSON.stringify(audit.mock.calls.at(-1)?.[0]);
    expect(entry).toContain('Host request marked resolved');
    expect(entry).toContain('\\\\[Free](https://evil.example)');
    expect(entry).toContain('\\\\*\\\\*bold');
    // Already resolved: the same version is stale.
    expect((await post(`${QUEUE}/1/resolve`, { version: '5' })).status).toBe(
      409,
    );
  });

  it('Mark resolved of a request with no event recorded changes nothing', async () => {
    const { post } = await setup({
      rows: [eventRequestRow({ status: 'failed', failure: 'No host.' })],
    });
    expect((await post(`${QUEUE}/1/resolve`, { version: '1' })).status).toBe(
      409,
    );
  });

  it('a Moderator is refused and nothing changes', async () => {
    const { post, publishRequest, store, audit } = await setup({
      leader: false,
    });
    const res = await post(`${QUEUE}/1/approve`, { version: '1' });
    expect(res.headers.location).toBe(`${QUEUE}?result=not-leadership`);
    await post(`${QUEUE}/1/deny`, { version: '1', reason: 'no' });
    await post(`${QUEUE}/1/resolve`, { version: '1' });
    expect(publishRequest).not.toHaveBeenCalled();
    expect(store.deny).not.toHaveBeenCalled();
    expect(store.resolve).not.toHaveBeenCalled();
    // One refusal post per window.
    expect(
      audit.mock.calls.filter(([e]) =>
        JSON.stringify(e).includes('Host request action refused'),
      ),
    ).toHaveLength(1);
  });

  it('Discord being unreachable refuses without changing anything', async () => {
    const { post, publishRequest } = await setup({
      leader: new Error('discord down'),
    });
    const res = await post(`${QUEUE}/1/approve`, { version: '1' });
    expect(res.headers.location).toBe(`${QUEUE}?result=leadership-unavailable`);
    expect(publishRequest).not.toHaveBeenCalled();
  });

  it('a bad version, id or action is refused', async () => {
    const { post, publishRequest } = await setup();
    expect(
      (await post(`${QUEUE}/1/approve`, { version: 'x' })).headers.location,
    ).toBe(`${QUEUE}?result=invalid`);
    expect((await post(`${QUEUE}/abc/approve`, { version: '1' })).status).toBe(
      404,
    );
    expect((await post(`${QUEUE}/1/publish`, { version: '1' })).status).toBe(
      404,
    );
    expect(publishRequest).not.toHaveBeenCalled();
  });

  it('a result code shows fixed text; anything else shows nothing', async () => {
    const { get } = await setup();
    expect((await get(`${QUEUE}?result=denied`)).text).toContain(
      HOST_REQUEST_RESULT_MESSAGES.denied,
    );
    const odd = await get(`${QUEUE}?result=${encodeURIComponent(HOSTILE)}`);
    expect(odd.text).not.toContain('<script>alert');
  });
});

describe('a request from someone banned or suspended', () => {
  const badge = (text: string) => `<span class="badge attn">${text}</span>`;
  // The menu has a page called Banned, so only the badges count.
  const MARKED = /badge attn">(Banned|Suspended until)/;
  const CANT = "We can't check whether they are banned or suspended";
  // Four days before the page's clock, for 30 days.
  const from = dayjs(PAGE_NOW).subtract(4, 'day');
  const day = from.format('YYYY-MM-DD');
  const until = `Suspended until ${from.add(29, 'day').format('MMM D, YYYY')}`;

  it('says so to a leader, on every request still to be decided', async () => {
    const { get, bannedAmong } = await setup({
      rows: [
        eventRequestRow({ id: '1', meetupMemberId: '4242' }),
        eventRequestRow({ id: '2', meetupMemberId: '4343', status: 'failed' }),
        eventRequestRow({ id: '3', meetupMemberId: '4444', status: 'denied' }),
      ],
      banned: ['4242', '4444'],
      suspended: { '4343': [day, 30] },
    });
    const { text } = await get(QUEUE);
    expect(bannedAmong).toHaveBeenCalledWith(
      expect.objectContaining({ meetupIds: ['4242', '4343'] }),
    );
    expect(text.split(badge('Banned'))).toHaveLength(2);
    expect(text).toContain(badge(until));
    const one = await get(`${QUEUE}?status=pending`);
    expect(one.text).toContain(badge('Banned'));
  });

  const APPROVE = '/approve"';
  const REFUSED = "They are banned, so this can't be published.";

  it('offers Approve for someone suspended, not for someone banned', async () => {
    const page = async (over: Parameters<typeof setup>[0]) =>
      (await (await setup(over)).get(QUEUE)).text;
    const suspended = await page({ suspended: { '4242': [day, 30] } });
    expect(suspended).toContain(APPROVE);
    expect(suspended).not.toContain(REFUSED);
    const banned = await page({
      banned: ['4242'],
      suspended: { '4242': [day, 30] },
    });
    expect(banned).toContain(REFUSED);
    expect(banned).not.toContain(APPROVE);
    expect(banned).toContain('/deny"');
    // Not known is not "banned": publishing asks again and refuses by itself.
    const unknown = await page({ banned: new Error('db down') });
    expect(unknown).toContain(APPROVE);
    expect(unknown).not.toContain(REFUSED);
  });

  it('knows them by the Discord account on the request too', async () => {
    const { get } = await setup({
      rows: [
        eventRequestRow({ id: '1', discordUserId: '323456789012345678' }),
        eventRequestRow({ id: '2', discordUserId: null }),
      ],
      viewerMeetupId: '9001',
      banned: ['323456789012345678'],
    });
    const { text } = await get(QUEUE);
    expect(text.split(badge('Banned'))).toHaveLength(2);
    expect(text).not.toContain(`action="${QUEUE}/1/approve"`);
    expect(text).toContain(`action="${QUEUE}/2/approve"`);
  });

  describe('that failed to publish for it', () => {
    const NEUTRAL = "This request can't be published.";
    const OTHER = '323456789012345678';
    const page = async (
      row: Partial<EventRequest>,
      over: Parameters<typeof setup>[0] = {},
      path = QUEUE,
    ) => {
      const { get } = await setup({
        rows: [
          eventRequestRow({
            status: 'failed',
            failure: PUBLISH_FAILURES.notAHost,
            ...row,
          }),
        ],
        viewerMeetupId: '9001',
        ...over,
      });
      const { text } = await get(path);
      return text.replace(/&#39;/g, "'").replace(/\s+/g, ' ');
    };
    const HINT = /active ban|blacklist/;

    it('gives the reason about someone else', async () => {
      const text = await page({ discordUserId: OTHER });
      expect(text).toContain(PUBLISH_FAILURES.notAHost);
      expect(text).not.toContain(NEUTRAL);
    });

    it.each<[string, Partial<EventRequest>, Parameters<typeof setup>[0]]>([
      ['sent from their Discord account', { discordUserId: USER.id }, {}],
      [
        'for their linked Meetup account',
        { discordUserId: null },
        { viewerMeetupId: '4242' },
      ],
      [
        'that may be theirs: no account is linked',
        { discordUserId: null },
        { viewerMeetupId: null },
      ],
      [
        'when who they are cannot be read',
        { discordUserId: OTHER },
        { viewerMeetupId: new Error('db down') },
      ],
    ])('gives none on a request %s', async (_what, row, over) => {
      // The same for a Moderator, who reads the page too.
      for (const leader of [true, false]) {
        // eslint-disable-next-line no-await-in-loop
        const text = await page(row, { ...over, leader });
        expect(text).toContain(NEUTRAL);
        expect(text).not.toMatch(HINT);
      }
    });

    it('gives none once it was denied, or in the list of one status', async () => {
      const denied = { discordUserId: USER.id, status: 'denied' } as const;
      expect(await page(denied)).not.toMatch(HINT);
      expect(await page(denied, {}, `${QUEUE}?status=denied`)).not.toMatch(
        HINT,
      );
      expect(
        await page({ discordUserId: USER.id }, {}, `${QUEUE}?status=failed`),
      ).toContain(NEUTRAL);
    });

    it('leaves every other failure as it is on their own request', async () => {
      expect(
        await page({
          discordUserId: USER.id,
          failure: PUBLISH_FAILURES.createFailed,
        }),
      ).toContain(PUBLISH_FAILURES.createFailed);
    });
  });

  it('says nothing about someone with neither, or whose suspension is over', async () => {
    const { get } = await setup({ suspended: { '4242': ['2025-01-01', 30] } });
    const { text } = await get(QUEUE);
    expect(text).not.toMatch(MARKED);
    expect(text).not.toContain(CANT);
  });

  it.each([false, new Error('discord down')])(
    'is not shown, or even read, for a Moderator (%s)',
    async (leader) => {
      const { get, bannedAmong, listByMemberIds } = await setup({
        leader,
        banned: ['4242'],
        suspended: { '4242': [day, 30] },
      });
      const { text } = await get(QUEUE);
      expect(text).toContain('Host requests');
      expect(text).not.toMatch(MARKED);
      expect(bannedAmong).not.toHaveBeenCalled();
      expect(listByMemberIds).not.toHaveBeenCalled();
    },
  );

  it('is not shown to a leader about themselves', async () => {
    const byDiscord = await setup({
      rows: [eventRequestRow({ discordUserId: USER.id })],
      banned: ['4242'],
    });
    expect((await byDiscord.get(QUEUE)).text).not.toContain(badge('Banned'));
    const byMeetup = await setup({
      viewerMeetupId: '4242',
      banned: ['4242'],
    });
    expect((await byMeetup.get(QUEUE)).text).not.toContain(badge('Banned'));
  });

  it('asks a leader with no linked account to link it where the request may be their own', async () => {
    const LINK = 'to see whether they are banned or suspended.';
    const page = async (discordUserId: string | null, banned: string[]) => {
      const { get, bannedAmong } = await setup({
        rows: [eventRequestRow({ discordUserId })],
        viewerMeetupId: null,
        banned,
      });
      const { text } = await get(QUEUE);
      return { text: text.replace(/\s+/g, ' '), bannedAmong };
    };
    // The same words whether or not they are, and it is not even read.
    const own = await page(null, ['4242']);
    expect(own.text).toContain(LINK);
    expect(own.text).toContain(APPROVE);
    expect(own.text).not.toMatch(MARKED);
    expect(
      own.bannedAmong.mock.calls.flatMap(([asked]) => asked.meetupIds),
    ).not.toContain('4242');
    expect((await page(null, [])).text).toContain(LINK);
    const other = await page('323456789012345678', ['4242']);
    expect(other.text).toContain(badge('Banned'));
    expect(other.text).not.toContain(LINK);
  });

  it('says it cannot be checked, never nothing', async () => {
    const { get } = await setup({ banned: new Error('db down') });
    const { status, text } = await get(QUEUE);
    expect(status).toBe(200);
    expect(text).toContain(CANT);
    // Nor when it is not known which request is the leader's own.
    const unknown = await setup({
      viewerMeetupId: new Error('db down'),
      banned: ['4242'],
    });
    const page = (await unknown.get(QUEUE)).text;
    expect(page).toContain(CANT);
    expect(page).not.toContain(badge('Banned'));
  });
});

describe('new hosts on the queue', () => {
  const MARK = '<span class="badge info">New host</span>';
  const cohosted = (over: { title?: string; hostIds?: string[] } = {}) => ({
    eventId: '900',
    title: 'Sample noodle night',
    // 7 PM on Dec 18 in Pacific time, already the 19th in UTC.
    dateTime: '2026-12-19T03:00:00.000Z',
    hostIds: ['4242', '5151'],
    ...over,
  });
  const answer = (
    hosted: ReturnType<typeof cohosted>[],
    newHost = true,
  ): NewHosts => ({
    records: new Map([['4242', { newHost, hosted }]]),
    names: new Map([['5151', 'Sample Dee']]),
    // 4 PM on Dec 22 in Pacific time, already the 23rd in UTC.
    asOf: new Date('2026-12-23T00:00:00.000Z'),
  });

  it('marks a new host and lists what they co-hosted, for a leader', async () => {
    const { get, newHosts } = await setup({
      newHosts: answer([
        cohosted(),
        cohosted({ title: 'Sample hike', hostIds: ['4242', '6161'] }),
      ]),
    });
    const { text } = await get(QUEUE);
    expect(newHosts).toHaveBeenCalledWith(['4242']);
    expect(text).toContain(MARK);
    expect(text).toContain('Events they co-hosted');
    expect(text).toContain('Only leadership sees this');
    expect(text).toContain('As of Dec 22, 2026');
    expect(text).toContain('<bdi>Sample noodle night</bdi>');
    expect(text).toContain('Dec 18, 2026');
    expect(text).toContain('href="https://www.meetup.com/members/5151/"');
    expect(text).toContain('Sample Dee');
    // No name stored: still a link, so a leader can look them up.
    expect(text).toContain('href="https://www.meetup.com/members/6161/"');
    expect(text.indexOf('Sample noodle night')).toBeLessThan(
      text.indexOf('Sample hike'),
    );
  });

  it('escapes the event title and the names', async () => {
    const { get } = await setup({
      newHosts: {
        ...answer([cohosted({ title: HOSTILE })]),
        names: new Map([['5151', HOSTILE]]),
      },
    });
    const { text } = await get(QUEUE);
    expect(text).toContain(MARK);
    expect(text).not.toContain('<script>alert');
    expect(text).not.toContain('<img src=x>');
  });

  it('says so for someone who has hosted nothing yet', async () => {
    const { get } = await setup({ newHosts: answer([]) });
    const { text } = await get(QUEUE);
    expect(text).toContain(MARK);
    expect(text).toContain('No events hosted with us yet.');
  });

  it('shows nothing new for someone who is not a new host', async () => {
    const { get } = await setup({ newHosts: answer([cohosted()], false) });
    const { text } = await get(QUEUE);
    expect(text).not.toMatch(/New host(?!s)/);
    expect(text).not.toContain('class="badge info">New host<');
    expect(text).not.toContain('Events they co-hosted');
  });

  it.each([
    ['a moderator', false],
    ['a failed Leadership check', new Error('discord down')],
  ])('reads and shows nothing for %s', async (_who, leader) => {
    const { get, newHosts } = await setup({
      leader,
      newHosts: answer([cohosted()]),
    });
    const { text } = await get(QUEUE);
    expect(text).toContain('Waiting (1)');
    expect(newHosts).not.toHaveBeenCalled();
    expect(text).not.toMatch(/New host(?!s)/);
    expect(text).not.toContain('class="badge info">New host<');
    expect(text).not.toContain('Sample noodle night');
  });

  it('says when the record cannot be read, and still offers Approve', async () => {
    const { get } = await setup({ newHosts: new Error('snapshot down') });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Their hosting record can't be read right now.");
    expect(res.text).toContain('Approve and publish');
    expect(res.text).not.toContain(MARK);
  });

  it('shows nothing with the feature off', async () => {
    const { get } = await setup({ newHosts: 'off' });
    const { text } = await get(QUEUE);
    expect(text).not.toMatch(/New host(?!s)/);
    expect(text).not.toContain('class="badge info">New host<');
    expect(text).not.toContain('hosting record');
  });

  it('asks only about guest hosts still waiting, on a filtered page too', async () => {
    const { get, newHosts } = await setup({
      rows: [
        eventRequestRow({ id: '1' }),
        eventRequestRow({ id: '2', tier: 'promoted', meetupMemberId: '77' }),
        eventRequestRow({ id: '3', status: 'denied', meetupMemberId: '88' }),
      ],
      newHosts: answer([cohosted()]),
    });
    expect((await get(QUEUE)).text.split(MARK)).toHaveLength(2);
    expect(newHosts).toHaveBeenCalledWith(['4242']);
    expect((await get(`${QUEUE}?status=pending`)).text).toContain(MARK);
    newHosts.mockClear();
    expect((await get(`${QUEUE}?status=denied`)).text).not.toContain(MARK);
    expect(newHosts).not.toHaveBeenCalled();
  });

  it.each([
    ['3, the mark goes and the box stays', new Map([['4242', 3]]), false],
    ['2, the mark stays', new Map([['4242', 2]]), true],
    ['unavailable, the mark stays', new Error('meetup down'), true],
  ])('with a live hosted count of %s', async (_what, hosted, marked) => {
    const { get } = await setup({ hosted, newHosts: answer([cohosted()]) });
    const { text } = await get(QUEUE);
    expect(text.includes(MARK)).toBe(marked);
    expect(text).toContain('Events they co-hosted');
    expect(text).toContain('As of Dec 22, 2026');
  });

  it('says the record cannot be read for someone the answer leaves out', async () => {
    const { get } = await setup({
      newHosts: { ...answer([]), records: new Map() },
    });
    const { text } = await get(QUEUE);
    expect(text).toContain("Their hosting record can't be read right now.");
    expect(text).not.toContain(MARK);
  });

  it.each([
    ['a record', { newHost: true, hosted: [cohosted()] }],
    ['an unreadable record', 'unavailable' as const],
  ])('the card itself shows %s to a leader only', (_what, record) => {
    const card = (leader: boolean) =>
      requestCard(eventRequestRow(), leader, 'csrf', PAGE_NOW, {
        checklist: undefined,
        hosted: undefined,
        asked: false,
        record,
        names: new Map(),
        asOf: new Date('2026-12-23T00:00:00.000Z'),
      }).toString();
    expect(card(true)).toMatch(/New host|hosting record/);
    const hidden = card(false);
    expect(hidden).not.toContain('New host');
    expect(hidden).not.toContain('Sample noodle night');
    expect(hidden).not.toContain('hosting record');
    expect(hidden).not.toContain('As of');
  });

  it('the card will not show a record it has no date for', () => {
    const card = requestCard(eventRequestRow(), true, 'csrf', PAGE_NOW, {
      checklist: undefined,
      hosted: undefined,
      asked: false,
      record: { newHost: true, hosted: [cohosted()] },
      names: new Map(),
      asOf: undefined,
    }).toString();
    expect(card).toContain("Their hosting record can't be read right now.");
    expect(card).not.toContain('New host');
    expect(card).not.toContain('Sample noodle night');
  });
});

describe('what their co-hosts said', () => {
  const MARK = '<span class="badge info">New host</span>';
  const ASK = '/dashboard/hosts/feedback/ask';
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(PAGE_NOW.getTime() - days * DAY);
  const noodle = {
    eventId: '900',
    title: 'Sample noodle night',
    dateTime: ago(6).toISOString(),
    hostIds: ['4242', '5151', '6161'],
  };
  const trivia = {
    eventId: '800',
    title: 'Sample trivia night',
    dateTime: ago(20).toISOString(),
    hostIds: ['4242', '7171'],
  };
  const records = (
    hosted: (typeof noodle)[] = [noodle, trivia],
    newHost = true,
  ): NewHosts => ({
    records: new Map([['4242', { newHost, hosted }]]),
    names: new Map([
      ['5151', 'Sample Dee'],
      ['6161', 'Sample Fay'],
      ['7171', 'Sample Hoa'],
    ]),
    asOf: ago(1),
  });
  /** An ask about the request's host (4242). */
  const ask = (over: Partial<FeedbackAsk>): Partial<FeedbackAsk> => ({
    eventId: '900',
    eventTitle: 'Sample noodle night',
    eventAt: new Date(noodle.dateTime),
    aboutId: '4242',
    askedId: '5151',
    toldAt: ago(5),
    closesAt: new Date(PAGE_NOW.getTime() + 8 * DAY),
    ...over,
  });
  const answered = (over: Partial<FeedbackAsk>) =>
    ask({ answer: 'yes', answeredAt: ago(4), version: 2, ...over });
  const three = [
    answered({ askedId: '5151', privateNote: 'Ran check-in alone.' }),
    answered({
      askedId: '6161',
      answer: 'support',
      privateNote: 'New to the list.',
      sharedNote: 'Thanks for greeting everyone!',
      sharedAt: ago(4),
    }),
    answered({
      eventId: '800',
      eventTitle: 'Sample trivia night',
      eventAt: new Date(trivia.dateTime),
      askedId: '7171',
      answer: 'not-yet',
      privateNote: 'Came late.',
    }),
  ];

  it('shows two events and three answers, newest event first, with who, when and both notes', async () => {
    const { get } = await setup({ newHosts: records(), feedback: three });
    const { text } = await get(QUEUE);
    expect(text).toContain(MARK);
    expect(text).toContain('What their co-hosts said');
    expect(text).toContain('Only leadership sees this');
    expect(text).not.toContain('Events they co-hosted');
    expect(text.indexOf('Sample noodle night')).toBeLessThan(
      text.indexOf('Sample trivia night'),
    );
    expect(text).toContain('<span class="badge ok">Yes</span>');
    expect(text).toContain('<span class="badge info">With some support</span>');
    expect(text).toContain('<span class="badge attn">Not yet</span>');
    expect(text).toContain('Ran check-in alone.');
    expect(text).toContain('New to the list.');
    expect(text).toContain('Came late.');
    expect(text).toContain('Note to them:');
    expect(text).toContain('Thanks for greeting everyone!');
    expect(text).toContain('Sample Dee');
    expect(text).toContain('Sample Hoa');
    expect(text).not.toContain('No answer yet');
    expect(text).not.toContain('Not asked');
  });

  it("shows They didn't come, and leaves the hosted count as it is", async () => {
    const { get } = await setup({
      hosted: new Map([['4242', 2]]),
      newHosts: records([noodle]),
      feedback: [answered({ answer: 'absent' })],
    });
    const { text } = await get(QUEUE);
    expect(text).toContain(
      '<span class="badge attn">They didn&#39;t come</span>',
    );
    expect(text).toContain('2 events hosted before');
    expect(text).toContain(MARK);
  });

  it.each([
    ['a minute after midnight', 1, 'asked today'],
    // Under 24 hours ago, and still the day before.
    ['a minute before midnight', -1, 'asked yesterday'],
  ])(
    'counts Pacific calendar days since an ask at %s',
    async (_what, minutes, words) => {
      const toldAt = tz(dayjs(PAGE_NOW))
        .startOf('day')
        .add(minutes, 'minute')
        .toDate();
      const { get } = await setup({
        newHosts: records([noodle]),
        feedback: [ask({ toldAt })],
      });
      expect((await get(QUEUE)).text).toContain(words);
    },
  );

  it('says who has not answered, since when, with Ask again', async () => {
    const { get } = await setup({
      newHosts: records([noodle]),
      feedback: [
        ask({ askedId: '5151', remindedAt: ago(2) }),
        ask({ askedId: '6161', toldAt: null }),
      ],
    });
    const { text } = await get(QUEUE);
    const flat = text.replace(/\s+/g, ' ');
    expect(flat).toContain('No answer yet');
    expect(flat).toContain('asked 5 days ago, reminded once');
    expect(flat).toContain('not messaged yet');
    expect(text).toContain('>Ask again</button>');
    expect(text).toContain(`action="${ASK}"`);
    expect(text).toContain('name="event" value="900"');
    expect(text).toContain('name="about" value="4242"');
    expect(text).toContain('name="asked" value="5151"');
  });

  it('says Not asked for a co-host nobody asked, with Ask for feedback', async () => {
    const { get } = await setup({
      newHosts: records([noodle]),
      feedback: [answered({ askedId: '5151' })],
    });
    const flat = (await get(QUEUE)).text.replace(/\s+/g, ' ');
    expect(flat).toContain('Not asked');
    expect(flat).toContain('>Ask for feedback</button>');
    expect(flat).toContain('name="asked" value="6161"');
    expect(flat).not.toContain('name="asked" value="5151"');
  });

  it('says feedback is deleted, once per event, for one over 12 months ago', async () => {
    const { get } = await setup({
      newHosts: records([{ ...noodle, dateTime: ago(367).toISOString() }]),
      feedback: [],
    });
    const flat = (await get(QUEUE)).text.replace(/\s+/g, ' ');
    expect(flat.match(/Feedback is deleted after 12 months/g)).toHaveLength(1);
    expect(flat).not.toContain('Not asked');
    expect(flat).not.toContain('name="asked"');
  });

  it('still says Not asked for an event under 12 months ago', async () => {
    const { get } = await setup({
      newHosts: records([{ ...noodle, dateTime: ago(360).toISOString() }]),
      feedback: [],
    });
    const flat = (await get(QUEUE)).text.replace(/\s+/g, ' ');
    expect(flat).toContain('Not asked');
    expect(flat).not.toContain('Feedback is deleted');
  });

  it('offers Ask for feedback only for an event the tick would still ask about', async () => {
    const week = { ...noodle, dateTime: ago(7).toISOString() };
    const { get } = await setup({
      newHosts: records([week]),
      feedback: [answered({ askedId: '5151' })],
    });
    const flat = (await get(QUEUE)).text.replace(/\s+/g, ' ');
    expect(flat).toContain('Not asked');
    expect(flat).not.toContain('Ask for feedback');
    expect(flat).not.toContain('name="asked"');
  });

  it('stops offering Ask again after two', async () => {
    const { get } = await setup({
      newHosts: records([noodle]),
      feedback: [ask({ askedId: '5151', askedAgain: 2 })],
    });
    const flat = (await get(QUEUE)).text.replace(/\s+/g, ' ');
    expect(flat).toContain('No answer yet');
    expect(flat).toContain('asked again twice');
    expect(flat).not.toContain('>Ask again</button>');
  });

  it('shows a leader nothing about themselves on their own request, and reads nothing', async () => {
    const { get, newHosts, feedback } = await setup({
      rows: [
        eventRequestRow({ id: '1', discordUserId: USER.id }),
        eventRequestRow({ id: '2', meetupMemberId: '4343' }),
      ],
      newHosts: {
        ...records(),
        records: new Map([
          ['4242', { newHost: true, hosted: [noodle] }],
          ['4343', { newHost: true, hosted: [] }],
        ]),
      },
      feedback: three,
    });
    const { text } = await get(QUEUE);
    expect(newHosts).toHaveBeenCalledWith(['4343']);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(text.split(MARK)).toHaveLength(2);
    expect(text).not.toContain('Ran check-in alone.');
    expect(text).not.toContain('Sample noodle night');
  });

  it("knows a leader's own request by their Meetup id, with no Discord account saved on it", async () => {
    const { get, newHosts, feedback } = await setup({
      rows: [
        eventRequestRow({ id: '1', discordUserId: null }),
        eventRequestRow({ id: '2', meetupMemberId: '4343' }),
      ],
      newHosts: {
        ...records(),
        records: new Map([
          ['4242', { newHost: true, hosted: [noodle] }],
          ['4343', { newHost: true, hosted: [] }],
        ]),
      },
      feedback: three,
      viewerMeetupId: '4242',
    });
    const { text } = await get(QUEUE);
    expect(newHosts).toHaveBeenCalledWith(['4343']);
    expect(text.split(MARK)).toHaveLength(2);
    expect(text).not.toContain('Ran check-in alone.');
    expect(text).not.toContain('Sample noodle night');
    expect(feedback).toHaveBeenCalledTimes(1);
  });

  describe('for a leader with no linked Meetup account', () => {
    const LINE =
      'Link your Meetup account to see what co-hosts said here, and whether they are banned or suspended.';
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    const SOMEONE = '999999999999999999';

    it('never reads or shows the answers on a request that may be their own', async () => {
      const { get, about } = await setup({
        rows: [eventRequestRow({ discordUserId: null })],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const text = flat((await get(QUEUE)).text);
      expect(about).not.toHaveBeenCalled();
      expect(text).toContain(LINE);
      // One press, and back to this request.
      expect(text).toMatch(
        /href="\/dashboard\/link\/meetup\/start\?back=request-\d+"/,
      );
      for (const said of [
        'Ran check-in alone.',
        'Thanks for greeting everyone!',
        'What their co-hosts said',
        'Not asked',
        ASK,
      ]) {
        expect(text).not.toContain(said);
      }
      // The rest of the card is as before.
      expect(text).toContain(MARK);
      expect(text).toContain('Events they co-hosted');
      expect(text).toContain('Approve and publish</button>');
    });

    const ROW = { discordUserId: null };
    const linkButtons = (text: string) =>
      [...text.matchAll(/class="button" href="[^"]*back=([^"]+)"/g)].map(
        (m) => m[1],
      );

    it('offers the button once for several such requests, and a short line on each', async () => {
      const { get } = await setup({
        rows: [
          eventRequestRow({ id: '1', ...ROW }),
          eventRequestRow({ id: '2', meetupMemberId: '4343', ...ROW }),
          eventRequestRow({ id: '3', status: 'failed', ...ROW }),
        ],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const { text } = await get(QUEUE);
      expect(linkButtons(text)).toEqual(['host-requests']);
      expect(text.split('What happens next?')).toHaveLength(2);
      expect(text.split('Signed in to Discord as')).toHaveLength(2);
      expect(text.split('id="link-meetup"')).toHaveLength(2);
      // Above the first request, and one tap away from each.
      expect(text.indexOf('id="link-meetup"')).toBeLessThan(
        text.indexOf('id="request-1"'),
      );
      expect(text.split('href="#link-meetup"')).toHaveLength(4);
      expect(flat(text)).toContain(
        '>Link your Meetup account</a> to see what co-hosts said here, and whether they are banned or suspended.',
      );
      // Still theirs to look at and decide.
      expect(text.split('Approve and publish</button>')).toHaveLength(3);
    });

    it('offers the button on the card when it is the only one', async () => {
      const { get } = await setup({
        rows: [eventRequestRow({ id: '7', ...ROW })],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const { text } = await get(QUEUE);
      expect(linkButtons(text)).toEqual(['request-7']);
      expect(text).not.toContain('link-meetup"');
    });

    it('offers it once too after an Ask that needs a linked account', async () => {
      const { get } = await setup({
        rows: [eventRequestRow({ id: '7', ...ROW })],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const { text } = await get(`${QUEUE}?result=feedback-unlinked`);
      expect(text).toContain('Nobody was asked. Link your Meetup account');
      expect(linkButtons(text)).toEqual(['host-requests']);
    });

    it('never says it is hidden for a ban: the same page for someone banned and someone not', async () => {
      const page = async (banned: string[]) => {
        const { get } = await setup({
          rows: [eventRequestRow({ id: '7', ...ROW })],
          newHosts: records(),
          feedback: three,
          viewerMeetupId: null,
          banned,
        });
        return (await get(QUEUE)).text.replace(
          /(name="_csrf" value|nonce)="[^"]*"/g,
          '',
        );
      };
      const text = await page(['4242']);
      expect(text).toBe(await page([]));
      expect(text).not.toContain('badge attn">Banned');
    });

    it('shows the same line when nothing was said, so it gives nothing away', async () => {
      const { get } = await setup({
        rows: [eventRequestRow({ discordUserId: null })],
        newHosts: records([noodle], false),
        feedback: [],
        viewerMeetupId: null,
      });
      expect(flat((await get(QUEUE)).text)).toContain(LINE);
    });

    it('nor when the hosting records cannot be read', async () => {
      const { get, about } = await setup({
        rows: [eventRequestRow({ discordUserId: null })],
        newHosts: new Error('postgres down'),
        feedback: three,
        viewerMeetupId: null,
      });
      const text = flat((await get(QUEUE)).text);
      expect(about).not.toHaveBeenCalled();
      expect(text).toContain(LINE);
      expect(text).not.toContain('Ran check-in alone.');
    });

    it("still shows the answers on a request with someone else's Discord account", async () => {
      const { get, about } = await setup({
        rows: [
          eventRequestRow({ id: '1', discordUserId: SOMEONE }),
          eventRequestRow({
            id: '2',
            meetupMemberId: '4343',
            discordUserId: null,
          }),
        ],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const text = flat((await get(QUEUE)).text);
      expect(about.mock.calls).toEqual([[['4242']]]);
      expect(text).toContain('Ran check-in alone.');
      expect(text.split(LINE)).toHaveLength(2);
    });

    it.each([
      ['an open one', 'pending' as const],
      ['one long decided', 'denied' as const],
    ])(
      'knows them on a second Discord account from %s sent with this one',
      async (_what, status) => {
        const rows = [
          eventRequestRow({ id: '1', status, discordUserId: USER.id }),
          eventRequestRow({ id: '2', discordUserId: SOMEONE }),
        ];
        const { get, about, newHosts } = await setup({
          rows,
          newHosts: records(),
          feedback: three,
          viewerMeetupId: null,
        });
        const text = flat((await get(`${QUEUE}?status=pending`)).text);
        expect(about).not.toHaveBeenCalled();
        expect(newHosts).not.toHaveBeenCalled();
        expect(text).not.toContain('Ran check-in alone.');
      },
    );

    it('reads nothing when their earlier requests cannot be read', async () => {
      const { get, feedback, newHosts, store } = await setup({
        rows: [eventRequestRow({ discordUserId: SOMEONE })],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      store.meetupIdsOf.mockRejectedValue(new Error('postgres down'));
      const res = await get(QUEUE);
      expect(res.status).toBe(200);
      expect(newHosts).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      expect(res.text).not.toContain('Ran check-in alone.');
      expect(store.meetupIdsOf).toHaveBeenCalledWith(USER.id, COUNT_READ_LIMIT);
    });

    it('shows nothing at all on a request with their own Discord account', async () => {
      const { get, about } = await setup({
        rows: [eventRequestRow({ discordUserId: USER.id })],
        newHosts: records(),
        feedback: three,
        viewerMeetupId: null,
      });
      const { text } = await get(QUEUE);
      expect(about).not.toHaveBeenCalled();
      expect(text).not.toContain('Ran check-in alone.');
      expect(flat(text)).not.toContain(LINE);
    });
  });

  it('a leader who linked another Meetup account sees nothing about the former one', async () => {
    const { get, about } = await setup({
      rows: [
        eventRequestRow({ id: '1', status: 'denied', discordUserId: USER.id }),
        eventRequestRow({ id: '2', discordUserId: '999999999999999999' }),
      ],
      newHosts: records(),
      feedback: three,
      viewerMeetupId: '1010',
    });
    const { text } = await get(QUEUE);
    expect(about).not.toHaveBeenCalled();
    expect(text).not.toContain('Ran check-in alone.');
  });

  it('a linked leader sees the answers on a request with no Discord account', async () => {
    const { get } = await setup({
      rows: [eventRequestRow({ discordUserId: null })],
      newHosts: records(),
      feedback: three,
      viewerMeetupId: '1010',
    });
    const { text } = await get(QUEUE);
    expect(text).toContain('Ran check-in alone.');
    expect(text).not.toContain('Link your Meetup account');
  });

  it("reads nothing about anyone when the viewer's Meetup id cannot be read", async () => {
    const { get, newHosts, feedback } = await setup({
      newHosts: records(),
      feedback: three,
      viewerMeetupId: new Error('postgres down'),
    });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(newHosts).not.toHaveBeenCalled();
    expect(feedback).not.toHaveBeenCalled();
    expect(res.text).not.toContain('Ran check-in alone.');
    // Never "not a New host": the card says it could not check.
    expect(res.text.replace(/\s+/g, ' ')).toContain(
      "Their hosting record can't be read right now.",
    );
  });

  it('stops offering Ask again once the event is 30 days old', async () => {
    const at = (days: number) => ({
      ...noodle,
      dateTime: ago(days).toISOString(),
    });
    const page = async (days: number) => {
      const { get } = await setup({
        newHosts: records([at(days)]),
        feedback: [ask({ askedId: '5151', eventAt: ago(days) })],
      });
      return (await get(QUEUE)).text.replace(/\s+/g, ' ');
    };
    expect(await page(30)).toContain('No answer yet');
    expect(await page(30)).not.toContain('>Ask again</button>');
    expect(await page(30 - 1 / 1440)).toContain('>Ask again</button>');
  });

  it('the card itself shows a leader nothing on their own request', () => {
    const card = requestCard(eventRequestRow(), true, 'csrf', PAGE_NOW, {
      checklist: undefined,
      hosted: undefined,
      asked: false,
      record: { newHost: true, hosted: [noodle] },
      names: new Map(),
      asOf: ago(1),
      feedback: memoryFeedbackStore(ago(30), [
        answered({ privateNote: 'SECRET words' }),
      ]).rows,
      own: true,
    }).toString();
    expect(card).not.toMatch(/SECRET|co-hosts said|New host|noodle/);
    expect(card).toContain('Approve');
  });

  it('keeps the box, without the mark, once they are no longer a new host', async () => {
    const solo = {
      ...trivia,
      eventId: '700',
      title: 'Sample solo walk',
      hostIds: ['4242'],
    };
    const { get } = await setup({
      newHosts: records([noodle, solo], false),
      feedback: [answered({ askedId: '5151' })],
    });
    const { text } = await get(QUEUE);
    expect(text).not.toContain(MARK);
    expect(text).toContain('What their co-hosts said');
    expect(text).toContain('Sample noodle night');
    // Only what was asked about: nobody is chased over an old event.
    expect(text).not.toContain('Sample solo walk');
    expect(text).not.toContain('Not asked');
  });

  it('shows no box for someone who is not a new host and was never asked about', async () => {
    const { get } = await setup({
      newHosts: records([noodle], false),
      feedback: [],
    });
    const { text } = await get(QUEUE);
    expect(text).not.toContain('What their co-hosts said');
    expect(text).not.toContain('Sample noodle night');
  });

  it.each([
    ['a moderator', false],
    ['a failed Leadership check', new Error('discord down')],
  ])('reads and shows nothing for %s', async (_who, leader) => {
    const { get, feedback } = await setup({
      leader,
      newHosts: records(),
      feedback: three,
    });
    const { text } = await get(QUEUE);
    expect(text).toContain('Waiting (1)');
    expect(feedback).not.toHaveBeenCalled();
    expect(text).not.toContain('co-hosts said');
    expect(text).not.toContain('Ran check-in alone.');
    expect(text).not.toContain('Thanks for greeting everyone!');
    expect(text).not.toContain(ASK);
  });

  it('is not read with the feature off', async () => {
    const { get, feedback } = await setup({ newHosts: 'off', feedback: three });
    const { text } = await get(QUEUE);
    expect(feedback).not.toHaveBeenCalled();
    expect(text).not.toContain('co-hosts said');
  });

  it("says feedback can't be read when the store fails, never No answer yet", async () => {
    const { get } = await setup({
      newHosts: records(),
      feedback: new Error('database down'),
    });
    const res = await get(QUEUE);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Feedback can't be read right now.");
    expect(res.text).not.toContain('No answer yet');
    expect(res.text).not.toContain('Not asked');
    expect(res.text).not.toContain(ASK);
    // The rest of the card is whole.
    expect(res.text).toContain(MARK);
    expect(res.text).toContain('Sample noodle night');
    expect(res.text).toContain('Approve and publish');
  });

  it('still shows what was said when the hosting record cannot be read', async () => {
    const { get } = await setup({
      newHosts: new Error('snapshot down'),
      feedback: [answered({ privateNote: 'Ran check-in alone.' })],
    });
    const { text } = await get(QUEUE);
    expect(text).toContain("Their hosting record can't be read right now.");
    expect(text).toContain('Ran check-in alone.');
    expect(text).not.toContain(MARK);
    expect(text).not.toContain('Not asked');
  });

  it('escapes the notes, the title and the names', async () => {
    const { get } = await setup({
      newHosts: {
        ...records([{ ...noodle, title: HOSTILE }]),
        names: new Map([['5151', HOSTILE]]),
      },
      feedback: [
        answered({
          eventTitle: HOSTILE,
          privateNote: HOSTILE,
          sharedNote: HOSTILE,
        }),
      ],
    });
    const { text } = await get(QUEUE);
    expect(text).toContain('What their co-hosts said');
    expect(text).not.toContain('<script>alert');
    expect(text).not.toContain('<img src=x>');
  });

  it.each([
    [
      'an answer',
      [answered({ privateNote: 'SECRET words', sharedNote: 'NOTE words' })],
    ],
    ['an unreadable store', 'unavailable' as const],
  ])('the card itself shows %s to a leader only', (_what, asks) => {
    const card = (leader: boolean) =>
      requestCard(eventRequestRow(), leader, 'csrf', PAGE_NOW, {
        checklist: undefined,
        hosted: undefined,
        asked: false,
        record: { newHost: true, hosted: [noodle] },
        names: new Map(),
        asOf: ago(1),
        feedback:
          asks === 'unavailable'
            ? asks
            : memoryFeedbackStore(ago(30), asks).rows,
      }).toString();
    expect(card(true)).toMatch(/SECRET words|Feedback can't be read/);
    const hidden = card(false);
    expect(hidden).not.toMatch(/SECRET|NOTE words|co-hosts said|Feedback/);
    expect(hidden).not.toContain(ASK);
  });

  describe('asking', () => {
    const body = { event: '900', about: '4242', asked: '6161' };

    it('adds an ask for a co-host who was not asked, open for 7 days', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [answered({ askedId: '5151' })],
      });
      const res = await post(ASK, body);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-asked`);
      expect(asks).toHaveLength(2);
      expect(asks[1]).toMatchObject({
        eventId: '900',
        eventTitle: 'Sample noodle night',
        aboutId: '4242',
        askedId: '6161',
        toldAt: null,
        closesAt: new Date(PAGE_NOW.getTime() + 7 * DAY),
      });
      expect(asks[1].eventAt.toISOString()).toBe(noodle.dateTime);
      expect(HOST_REQUEST_RESULT_MESSAGES['feedback-asked']).toBe(
        "They'll get a message between 10 AM and 8 PM Pacific.",
      );
    });

    it('asks everyone who has not answered when no one is named', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [],
      });
      const res = await post(ASK, { event: '900', about: '4242' });
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-asked`);
      expect(asks.map((a) => a.askedId)).toEqual(['5151', '6161']);
    });

    it('asks again once, then says they were already asked today', async () => {
      const { post, asks, get } = await setup({
        newHosts: records([noodle]),
        feedback: [ask({ askedId: '6161', remindedAt: ago(2) })],
      });
      const first = await post(ASK, body);
      expect(first.headers.location).toBe(`${QUEUE}?result=feedback-asked`);
      expect(asks[0]).toMatchObject({ toldAt: null, remindedAt: null });
      // Their message went out; the same day.
      asks[0].toldAt = PAGE_NOW;
      const second = await post(ASK, body);
      expect(second.headers.location).toBe(`${QUEUE}?result=feedback-too-soon`);
      expect(asks).toHaveLength(1);
      expect((await get(`${QUEUE}?result=feedback-too-soon`)).text).toContain(
        'They were already asked today.',
      );
    });

    it('asks again twice at most', async () => {
      const { post, asks, get } = await setup({
        newHosts: records([noodle]),
        feedback: [ask({ askedId: '6161', askedAgain: 2 })],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-limit`);
      expect(asks[0].toldAt).not.toBeNull();
      expect((await get(`${QUEUE}?result=feedback-limit`)).text).toContain(
        'They were already asked again twice. Nobody was asked.',
      );
    });

    it('asks nobody new about someone who is no longer a new host', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle], false),
        feedback: [],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-not-new`);
      expect(asks).toEqual([]);
      expect(HOST_REQUEST_RESULT_MESSAGES['feedback-not-new']).toBe(
        'Nobody was asked. They are no longer a New host.',
      );
    });

    it('still asks again someone already asked, past the new host stage and the 7 days', async () => {
      const old = { ...noodle, dateTime: ago(10).toISOString() };
      const { post, asks } = await setup({
        newHosts: records([old], false),
        feedback: [ask({ askedId: '6161' })],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-asked`);
      expect(asks[0].toldAt).toBeNull();
    });

    it.each([
      ['exactly 7 days', 7, 'feedback-too-old', 0],
      ['a minute under 7 days', 7 - 1 / 1440, 'feedback-asked', 1],
    ])(
      'for an event %s ago, a new ask: %s',
      async (_what, days, code, added) => {
        const { post, asks } = await setup({
          newHosts: records([{ ...noodle, dateTime: ago(days).toISOString() }]),
          feedback: [],
        });
        const res = await post(ASK, body);
        expect(res.headers.location).toBe(`${QUEUE}?result=${code}`);
        expect(asks).toHaveLength(added);
      },
    );

    it('a second click on Ask for feedback does not use up an Ask again', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [],
      });
      expect((await post(ASK, body)).headers.location).toBe(
        `${QUEUE}?result=feedback-asked`,
      );
      const second = await post(ASK, body);
      expect(second.headers.location).toBe(`${QUEUE}?result=feedback-pending`);
      expect(asks).toHaveLength(1);
      expect(asks[0].askedAgain).toBe(0);
      expect(HOST_REQUEST_RESULT_MESSAGES['feedback-pending']).toBe(
        'They were already asked. Their message has not gone out yet.',
      );
    });

    it('Ask again before the last message went out changes nothing', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [ask({ askedId: '6161', toldAt: null, askedAgain: 1 })],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-pending`);
      expect(asks[0].askedAgain).toBe(1);
    });

    it.each([
      ['exactly 30 days', 30, 'feedback-over', 0],
      ['a minute under 30 days', 30 - 1 / 1440, 'feedback-asked', 1],
    ])(
      'for an event %s ago, Ask again: %s',
      async (_what, days, code, again) => {
        const { post, asks } = await setup({
          newHosts: records([{ ...noodle, dateTime: ago(days).toISOString() }]),
          feedback: [ask({ askedId: '6161', eventAt: ago(days) })],
        });
        const res = await post(ASK, body);
        expect(res.headers.location).toBe(`${QUEUE}?result=${code}`);
        expect(asks[0].askedAgain).toBe(again);
        expect(HOST_REQUEST_RESULT_MESSAGES['feedback-over']).toBe(
          'Nobody was asked again. That event was 30 days ago or more.',
        );
      },
    );

    it('refuses a leader asking about themselves, and reads nothing', async () => {
      const { post, asks, newHosts, feedback } = await setup({
        newHosts: records([noodle]),
        feedback: [],
        viewerMeetupId: '4242',
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-own`);
      expect(asks).toEqual([]);
      expect(newHosts).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
      expect(HOST_REQUEST_RESULT_MESSAGES['feedback-own']).toBe(
        'Nobody was asked. You cannot ask for feedback about yourself.',
      );
    });

    it('refuses a leader asking about their former Meetup account', async () => {
      const { post, asks, newHosts, feedback } = await setup({
        rows: [eventRequestRow({ status: 'denied', discordUserId: USER.id })],
        newHosts: records([noodle]),
        feedback: [],
        viewerMeetupId: '1010',
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-own`);
      expect(asks).toEqual([]);
      expect(newHosts).not.toHaveBeenCalled();
      expect(feedback).not.toHaveBeenCalled();
    });

    it('asks nobody when the requests they sent before cannot be read', async () => {
      const { post, asks, newHosts, store } = await setup({
        newHosts: records([noodle]),
        feedback: [],
        viewerMeetupId: '1010',
      });
      store.meetupIdsOf.mockRejectedValue(new Error('postgres down'));
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-failed`);
      expect(asks).toEqual([]);
      expect(store.meetupIdsOf).toHaveBeenCalledWith(USER.id, COUNT_READ_LIMIT);
      expect(newHosts).not.toHaveBeenCalled();
    });

    it("asks nobody when the viewer's Meetup id cannot be read", async () => {
      const { post, asks, newHosts } = await setup({
        newHosts: records([noodle]),
        feedback: [],
        viewerMeetupId: new Error('postgres down'),
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-failed`);
      expect(asks).toEqual([]);
      expect(newHosts).not.toHaveBeenCalled();
    });

    it('asking everyone on an old event asks again only those already asked', async () => {
      const old = { ...noodle, dateTime: ago(10).toISOString() };
      const { post, asks } = await setup({
        newHosts: records([old]),
        feedback: [ask({ askedId: '5151' })],
      });
      const res = await post(ASK, { event: '900', about: '4242' });
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-asked`);
      expect(asks.map((a) => a.askedId)).toEqual(['5151']);
    });

    it('does not ask again someone who answered', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [answered({ askedId: '6161' })],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-answered`);
      expect(asks[0].answer).toBe('yes');
    });

    it.each([
      ['a moderator', false, 'not-leadership'],
      [
        'a Leadership check that fails',
        new Error('discord down'),
        'leadership-unavailable',
      ],
    ])('is refused for %s, and nothing is read', async (_who, leader, code) => {
      const { post, asks, feedback, newHosts } = await setup({
        leader,
        newHosts: records([noodle]),
        feedback: [],
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=${code}`);
      expect(asks).toEqual([]);
      expect(feedback).not.toHaveBeenCalled();
      expect(newHosts).not.toHaveBeenCalled();
    });

    it.each([
      ['an event the person did not co-host', { ...body, event: '999' }],
      ['an event they hosted alone', { ...body, event: '700' }],
      ['someone who was not a host of it', { ...body, asked: '8888' }],
      ['the person themselves', { ...body, asked: '4242' }],
      ['a missing event', { about: '4242' }],
      ['an id that is not one', { ...body, about: '42 42' }],
    ])('refuses %s', async (_what, sent) => {
      const { post, asks } = await setup({
        newHosts: records([
          noodle,
          { ...noodle, eventId: '700', hostIds: ['4242'] },
        ]),
        feedback: [],
      });
      const res = await post(ASK, sent);
      expect(res.headers.location).toBe(`${QUEUE}?result=invalid`);
      expect(asks).toEqual([]);
    });

    it('takes the event and its hosts from the record, never from the form', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [],
      });
      await post(ASK, {
        ...body,
        title: 'Forged title',
        eventTitle: 'Forged title',
        hostIds: '8888',
      });
      expect(asks).toHaveLength(1);
      expect(asks[0]).toMatchObject({
        eventTitle: 'Sample noodle night',
        askedId: '6161',
      });
    });

    it('is a 404 with the feature off', async () => {
      const { post, asks } = await setup({ newHosts: 'off', feedback: [] });
      expect((await post(ASK, body)).status).toBe(404);
      expect(asks).toEqual([]);
    });

    it.each([
      [
        'the hosting record',
        { newHosts: new Error('snapshot down'), feedback: [] },
      ],
      ['the feedback store', { feedback: new Error('database down') }],
    ])('asks nobody when %s cannot be read', async (_what, over) => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        ...over,
      });
      const res = await post(ASK, body);
      expect(res.headers.location).toBe(`${QUEUE}?result=feedback-failed`);
      expect(asks).toEqual([]);
    });

    it('needs the CSRF token', async () => {
      const { post, asks } = await setup({
        newHosts: records([noodle]),
        feedback: [],
      });
      expect((await post(ASK, { ...body, _csrf: 'nope' })).status).toBe(403);
      expect(asks).toEqual([]);
    });
  });
});
