/** That production gives Home the way in to check-in, and the menu its page. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { productionFeatures } from '../../../src/lib/features/service.js';
import { withOrganizerMeetup } from '../../../src/lib/reports/organizerMeetup.js';
import { InMemoryMemberRepository } from '../../../src/lib/repositories/inMemoryMemberRepository.js';
import { PostgresCheckinReminderRepository } from '../../../src/lib/repositories/postgresCheckinReminderRepository.js';
import { PostgresHostingPathRepository } from '../../../src/lib/repositories/postgresHostingPathRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import { hostPagesFromEnv } from '../../../src/web/host/hostDeps.js';
import {
  DISCORD_USER,
  HOST,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

vi.mock('../../../src/lib/reports/organizerMeetup.js', async (original) => ({
  ...(await original<object>()),
  withOrganizerMeetup: vi.fn(),
}));

afterEach(closeServers);
afterEach(() => vi.restoreAllMocks());

/** The pages production registers, with one event of theirs in half an hour. */
async function open(path: string, on: boolean, hostingPath = false) {
  vi.spyOn(productionFeatures(), 'enabled').mockImplementation(
    async (key) => hostingPath && key === 'hosting-path',
  );
  const decide = vi.spyOn(productionFeatures(), 'decide').mockResolvedValue(on);
  vi.spyOn(InMemoryMemberRepository, 'instance').mockReturnValue({
    findByMeetupId: async () => ({ discordUserId: DISCORD_USER.id }),
  } as never);
  const stopped = vi.fn(async () => true);
  const choices = vi
    .spyOn(PostgresCheckinReminderRepository, 'instance')
    .mockResolvedValue({ stopped } as never);
  const node = {
    id: '900',
    title: 'Sample Dumpling Night',
    dateTime: new Date(Date.now() + 30 * 60_000).toISOString(),
    eventUrl: 'https://www.meetup.com/sample-group/events/900/',
    status: 'ACTIVE',
    eventHosts: [{ member: { id: '4242', name: 'Sample Dee' } }],
  };
  vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
    run({
      getGroupEvents: async () => ({
        groupByUrlname: {
          events: { edges: [{ node }], pageInfo: { hasNextPage: false } },
        },
      }),
    } as never),
  );
  const { req } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(HOST),
    pages: hostPagesFromEnv({}),
  });
  const sid = await signInWithDiscord(req);
  const res = await req.get(path).set('Cookie', sid);
  return { status: res.status, page: res.text, decide, choices, stopped };
}

describe('check-in on the host site, as production wires it', () => {
  it('Home has the way in, and the menu the reminders page', async () => {
    const { status, page, decide, choices } = await open('/host', true);
    expect(status).toBe(200);
    expect(page).toContain('href="/host/events/900/checkin"');
    expect(page).toContain('href="/host/checkin-reminders"');
    expect(decide).toHaveBeenCalledWith('check-in', {
      meetupMemberId: '4242',
      leadership: false,
    });
    // For the menu and for Home together.
    expect(
      decide.mock.calls.filter(([key]) => key === 'check-in'),
    ).toHaveLength(1);
    // Home does not depend on the choice.
    expect(choices).not.toHaveBeenCalled();
  });

  it('with the switch Off, Home has neither', async () => {
    const { status, page } = await open('/host', false);
    expect(status).toBe(200);
    expect(page).toContain('Sample Dumpling Night');
    expect(page).not.toContain('heckin');
    expect(page).not.toContain('heck-in');
  });

  it.each([
    '/host/path',
    '/host/path/guide',
    '/host/path/quiz',
    '/host/path/quiz/results',
    '/host/checkin-reminders',
  ])('%s has both lines in the menu, asked once', async (path) => {
    vi.spyOn(PostgresHostingPathRepository, 'instance').mockResolvedValue({
      hasPassed: async () => true,
    } as never);
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady: async () => true,
      memberEvents: async () => [],
    } as never);
    const { status, page, decide } = await open(path, true, true);
    expect(status).toBe(200);
    expect(page).toMatch(/class="item"[^>]*href="\/host\/checkin-reminders"/);
    expect(page).toContain('href="/host/path"');
    expect(
      decide.mock.calls.filter(([key]) => key === 'check-in'),
    ).toHaveLength(1);
  });

  it('with the switch Off, the Become a host page has no line', async () => {
    const { status, page } = await open('/host/path', false, true);
    expect(status).toBe(200);
    expect(page).not.toContain('checkin-reminders');
  });

  it('the reminders page reads the live link and the saved choice', async () => {
    const { status, page, stopped } = await open(
      '/host/checkin-reminders',
      true,
    );
    expect(status).toBe(200);
    expect(page).toContain('<span class="badge neutral">Off</span>');
    expect(stopped).toHaveBeenCalledWith('4242');
  });
});
