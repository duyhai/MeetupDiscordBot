import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import type { HostedWith } from '../../src/lib/hostingPath/newHost.js';
import {
  NewEventRequest,
  PostgresEventRequestRepository,
  ensureEventRequestSchema,
} from '../../src/lib/repositories/postgresEventRequestRepository.js';
import {
  PostgresFeedbackRepository,
  ensureFeedbackSchema,
} from '../../src/lib/repositories/postgresFeedbackRepository.js';
import { PostgresMemberRepository } from '../../src/lib/repositories/postgresMemberRepository.js';
import { registerAllProtectedRoutes } from '../../src/web/routes/dashboardPages.js';
import { renderHomeReports } from '../../src/web/routes/home.js';
import {
  ORIGIN,
  USER,
  closeServers,
  makeApp,
  signIn,
} from '../web/dashboardHarness.js';
import {
  PAGE_NOW,
  fakeOrganizerDeps,
  fakePageDeps,
} from '../web/routes/pageFakes.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(PAGE_NOW.getTime() - days * DAY);
const LEAD = '223456789012345678';
const SOMEONE = '323456789012345678';
/** The viewer's former Meetup account: a New host, with a denied request. */
const FORMER = '4242';
/** Another former one: no longer a New host, with a published request. */
const OLDER = '2626';
/** The Meetup account the viewer is linked to now. */
const NOW_LINKED = '4343';
const OTHER = '3131';
const DEE = '5151';
const EVENTS: HostedWith[] = [FORMER, OTHER].map((id) => ({
  eventId: `9${id}`,
  title: 'Sample noodle night',
  dateTime: ago(3).toISOString(),
  hostIds: [id, DEE],
}));

const request = (over: Partial<NewEventRequest>): NewEventRequest => ({
  meetupMemberId: OTHER,
  discordUserId: SOMEONE,
  hostName: 'Sample Oth',
  tier: 'regular',
  kind: 'fresh',
  sourceEventId: null,
  title: 'Sample tea night',
  description: 'Bring a cup.',
  startLocal: '2026-12-05T19:00',
  duration: 'PT2H',
  rsvpLimit: 12,
  guestLimit: 1,
  featuredPhotoId: null,
  venueId: null,
  howToFindUs: null,
  ...over,
});

/**
 * The staff pages that show or count what co-hosts said, on the real request,
 * feedback and member stores. Discord and the hosting records are faked.
 */
(POSTGRES_AVAILABLE ? describe : describe.skip)(
  "a leader's own co-host feedback, on Postgres",
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let requests: PostgresEventRequestRepository;
    let feedback: PostgresFeedbackRepository;
    let members: PostgresMemberRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('own_feedback');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 3,
      });
      await ensureEventRequestSchema(pool);
      await ensureFeedbackSchema(pool);
      members = await PostgresMemberRepository.instance();
      requests = new PostgresEventRequestRepository(pool);
      feedback = new PostgresFeedbackRepository(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_request_events, event_requests, cohost_feedback,
                  members RESTART IDENTITY CASCADE`,
      );
      // Waiting now, each sent with somebody else's Discord account.
      await requests.create(request({ meetupMemberId: FORMER }));
      await requests.create(request({}));
      await feedback.add(
        [FORMER, OTHER, OLDER].map((aboutId) => ({
          eventId: `9${aboutId}`,
          eventTitle: 'Sample noodle night',
          eventAt: ago(3),
          aboutId,
          askedId: DEE,
          closesAt: new Date(PAGE_NOW.getTime() + 8 * DAY),
        })),
      );
      for (const aboutId of [FORMER, OTHER, OLDER]) {
        // eslint-disable-next-line no-await-in-loop -- a fixture
        const [ask] = await feedback.about([aboutId]);
        // eslint-disable-next-line no-await-in-loop -- a fixture
        const saved = await feedback.answer(
          ask.id,
          DEE,
          ask.version,
          {
            answer: 'yes',
            privateNote: `Sample note on ${aboutId}.`,
            sharedNote: null,
          },
          ago(1),
        );
        expect(saved).toBe('saved');
      }
    });

    afterEach(closeServers);

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    /** What the viewer once sent as their former accounts, both decided. */
    async function sentBefore() {
      const denied = await requests.create(
        request({ meetupMemberId: FORMER, discordUserId: USER.id }),
      );
      await requests.deny(denied?.id ?? '', 1, LEAD, 'No');
      const published = await requests.create(
        request({ meetupMemberId: OLDER, discordUserId: USER.id }),
      );
      const id = published?.id ?? '';
      await requests.startPublishing(id, 1, LEAD, ['pending']);
      await requests.recordCreated(
        id,
        2,
        '317000001',
        'https://www.meetup.com/1-5genasians/events/317000001/',
      );
      expect(
        (await requests.finish(id, 3, { status: 'published' }))?.status,
      ).toBe('published');
    }

    const link = async (meetupId: string) =>
      members.upsert({
        discordUserId: USER.id,
        meetupId,
        meetupName: 'Sample Lee',
        meetupMemberUrl: null,
        onboardMethod: 'self_onboard',
        onboardedBy: null,
      });

    async function open() {
      const pages = fakePageDeps({
        now: () => PAGE_NOW,
        isLeadership: async () => true,
        hostingPathOn: async () => true,
        eventRequests: async () => requests,
        feedback: async () => feedback,
        newAnswers: async (since) => feedback.answeredSince(since),
        memberNames: async () => new Map(),
        recentEvents: async () => EVENTS,
        newHosts: async (ids) => ({
          records: new Map(
            ids.map((id) => [
              id,
              {
                newHost: [FORMER, OTHER].includes(id),
                hosted: EVENTS.filter((e) => e.hostIds.includes(id)),
              },
            ]),
          ),
          names: new Map(),
          asOf: ago(1),
        }),
        viewerMeetupId: async (id) =>
          (await members.findByDiscordId(id))?.meetupId ?? undefined,
      });
      const { req } = await makeApp({
        now: () => PAGE_NOW.getTime(),
        staffRoles: async () => ['leadership'],
        hostingPathOn: async () => true,
        homeReports: (viewer) => renderHomeReports(pages, viewer),
        protectedRoutes: (r) =>
          registerAllProtectedRoutes(r, {
            organizer: fakeOrganizerDeps(),
            pages,
          }),
      });
      const cookie = await signIn(req);
      const get = async (path: string) =>
        (await req.get(path).set('Cookie', cookie)).text.replace(/\s+/g, ' ');
      const home = await get('/dashboard');
      const token = /name="_csrf" value="([^"]+)"/.exec(home)?.[1];
      return {
        home,
        queue: await get('/dashboard/hosts/requests?status=pending'),
        newHosts: await get('/dashboard/hosts/new'),
        ask: async () =>
          (
            await req
              .post('/dashboard/hosts/feedback/ask')
              .set('Cookie', cookie)
              .set('Origin', ORIGIN)
              .type('form')
              .send({
                _csrf: token,
                event: `9${FORMER}`,
                about: FORMER,
                asked: DEE,
              })
          ).headers.location,
      };
    }

    const note = (id: string) => `Sample note on ${id}.`;

    it('is hidden everywhere after they link another Meetup account', async () => {
      await sentBefore();
      await link(NOW_LINKED);
      const seen = await open();
      for (const page of [seen.queue, seen.newHosts]) {
        expect(page).toContain(note(OTHER));
        expect(page).not.toContain(note(FORMER));
        expect(page).not.toContain(note(OLDER));
      }
      expect(seen.newHosts).not.toContain('Answered this week');
      expect(seen.home).toContain('1 event request waiting, from a new host');
      expect(seen.home).toContain('1 new answer about a co-host');
      expect(await seen.ask()).toMatch(/result=feedback-own$/);
    });

    it('is hidden everywhere while they are still linked to it', async () => {
      await link(FORMER);
      const seen = await open();
      for (const page of [seen.queue, seen.newHosts]) {
        expect(page).toContain(note(OTHER));
        expect(page).not.toContain(note(FORMER));
      }
      expect(seen.home).toContain('1 event request waiting, from a new host');
      expect(seen.home).toContain('2 new answers about co-hosts');
      expect(await seen.ask()).toMatch(/result=feedback-own$/);
    });

    it('is hidden with no linked account, which other pages ask for first', async () => {
      await sentBefore();
      const seen = await open();
      expect(seen.queue).toContain(note(OTHER));
      expect(seen.queue).not.toContain(note(FORMER));
      expect(seen.newHosts).toContain('Link your Meetup account to see this');
      expect(seen.newHosts).not.toContain('Sample note on');
      expect(seen.home).toContain('Link your Meetup account to see new');
      expect(seen.home).not.toMatch(/\d new answer/);
      expect(await seen.ask()).toMatch(/result=feedback-unlinked$/);
    });

    it('leaves everything readable to a leader it is not about', async () => {
      await link(NOW_LINKED);
      const seen = await open();
      expect(seen.queue).toContain(note(FORMER));
      expect(seen.queue).toContain(note(OTHER));
      expect(seen.newHosts).toContain(note(FORMER));
      expect(seen.newHosts).toContain(note(OTHER));
      expect(seen.newHosts).toContain('Answered this week');
      expect(seen.newHosts).toContain(note(OLDER));
      expect(seen.home).toContain('2 event requests waiting, from new hosts');
      expect(seen.home).toContain('3 new answers about co-hosts');
      expect(await seen.ask()).toMatch(/result=feedback-answered$/);
    });
  },
);
