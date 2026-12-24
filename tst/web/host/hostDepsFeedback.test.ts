/**
 * The production wiring of the feedback pages and the path page's feedback
 * reads. The pages' own tests pass these in by hand, so only this holds
 * production to who is asked about, who is told, and in which words.
 */
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { productionFeatures } from '../../../src/lib/features/service.js';
import { PostgresFeedbackRepository } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { PostgresLeaderboardRepository } from '../../../src/lib/repositories/postgresLeaderboardRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import * as memberRepository from '../../../src/util/memberRepository.js';
import {
  cohostPageDeps,
  feedbackPageDeps,
  pathPageDeps,
  setHostClient,
} from '../../../src/web/host/hostDeps.js';

vi.mock('../../../src/util/memberRepository.js', () => ({
  ApplicationMemberRepository: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  setHostClient(undefined);
});

const now = () => new Date('2026-12-23T20:00:00Z');

describe('feedbackPageDeps (the production wiring of the feedback pages)', () => {
  it('tells the co-host, and only them, that a note was left: the event and a link', async () => {
    const findByMeetupId = vi.fn(async (meetupId: string) => ({
      discordUserId: `d${meetupId}`,
    }));
    vi.mocked(memberRepository.ApplicationMemberRepository).mockResolvedValue({
      findByMeetupId,
    } as never);
    const send = vi.fn(async () => undefined);
    setHostClient({ users: { send } } as unknown as Client);

    await feedbackPageDeps().tellNote('111', {
      id: '900',
      title: 'Sample noodle night',
    });

    expect(findByMeetupId.mock.calls).toEqual([['111']]);
    expect(send).toHaveBeenCalledTimes(1);
    const [to, message] = send.mock.calls[0] as unknown as [
      string,
      { content: string; allowedMentions: unknown },
    ];
    expect(to).toBe('d111');
    expect(message.content).toMatch(
      /^A host you worked with left you a note about "Sample noodle night"\. Read it here: https?:\/\/[^/]+\/host\/path$/,
    );
    expect(message.allowedMentions).toEqual({ parse: [] });
  });

  it('asks the flag for the co-host, not as leadership, whether they can read a note', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockResolvedValue(true);
    expect(await feedbackPageDeps().canRead('111')).toBe(true);
    expect(enabled.mock.calls).toEqual([
      ['hosting-path', { meetupMemberId: '111', leadership: false }],
    ]);
  });
});

describe('pathPageDeps (feedback step and notes)', () => {
  const deps = () =>
    pathPageDeps(cohostPageDeps({ fetchGroupEvents: async () => [], now }));

  it("reads the step and the notes for the id it is given, with the host's name", async () => {
    const progressOf = vi.fn(async () => [
      {
        eventTitle: 'Sample noodle night',
        answered: false,
        closesAt: new Date('2999-01-01T00:00:00Z'),
      },
    ]);
    const notesFor = vi.fn(async () => [
      {
        eventTitle: 'Sample noodle night',
        eventAt: new Date('2026-12-23T03:00:00Z'),
        askedId: '5151',
        sharedNote: 'Thanks!',
        sharedAt: new Date('2026-12-23T19:00:00Z'),
      },
    ]);
    vi.spyOn(PostgresFeedbackRepository, 'instance').mockResolvedValue({
      progressOf,
      notesFor,
      feedbackDone: async () => false,
    } as unknown as PostgresFeedbackRepository);
    const names = vi.spyOn(PostgresLeaderboardRepository, 'instance');
    names.mockResolvedValue({
      hostNames: async () => new Map([['5151', 'Sample Dee']]),
    } as unknown as PostgresLeaderboardRepository);

    expect(await deps().feedback('4242')).toEqual({
      step: 'waiting',
      eventTitle: 'Sample noodle night',
    });
    expect(progressOf.mock.calls).toEqual([['4242']]);

    const note = {
      eventTitle: 'Sample noodle night',
      eventAt: new Date('2026-12-23T03:00:00Z'),
      text: 'Thanks!',
    };
    expect(await deps().notes('4242')).toEqual([
      { ...note, from: 'Sample Dee' },
    ]);
    expect(notesFor.mock.calls).toEqual([['4242']]);

    // Names that cannot be read leave "your host"; the note still shows.
    names.mockRejectedValue(new Error('db down'));
    expect(await deps().notes('4242')).toEqual([{ ...note, from: undefined }]);
  });

  it('reads the hosting record of the same person once feedback may be deleted', async () => {
    vi.spyOn(PostgresFeedbackRepository, 'instance').mockResolvedValue({
      progressOf: async () => [],
      feedbackDone: async () => false,
      startedAt: async () => new Date('2020-01-01T00:00:00Z'),
    } as unknown as PostgresFeedbackRepository);
    const hostedWith = vi.fn(async () => [
      {
        eventId: '900',
        title: 'Sample noodle night',
        dateTime: '2020-06-01T03:00:00.000Z',
        hostIds: ['4242', '5151'],
      },
    ]);
    const isReady = vi.fn(async () => true);
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady,
      hostedWith,
    } as unknown as PostgresSnapshotRepository);
    expect(await deps().feedback('4242')).toEqual({ step: 'passed' });
    expect(hostedWith.mock.calls).toEqual([[['4242']]]);
    isReady.mockResolvedValue(false);
    await expect(deps().feedback('4242')).rejects.toThrow('not ready');
  });

  it('rejects when the store does, so the page can say it is unavailable', async () => {
    vi.spyOn(PostgresFeedbackRepository, 'instance').mockRejectedValue(
      new Error('db down'),
    );
    await expect(deps().feedback('4242')).rejects.toThrow('db down');
    await expect(deps().notes('4242')).rejects.toThrow('db down');
  });
});
