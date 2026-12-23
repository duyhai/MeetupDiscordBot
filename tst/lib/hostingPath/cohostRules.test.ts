import { describe, expect, it } from 'vitest';

import {
  VolunteerFacts,
  closedForGood,
  hasLapsed,
  isOpen,
  maxSpots,
  spotsLeft,
  volunteerBlock,
} from '../../../src/lib/hostingPath/cohostRules.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type {
  CohostRequest,
  CohostStatus,
  Opening,
} from '../../../src/lib/repositories/postgresCohostRepository.js';

const NOW = new Date('2026-12-01T20:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const startsIn = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const event = (over: Partial<HostEvent> = {}): HostEvent => ({
  id: '1',
  title: 'Sample dinner',
  dateTime: startsIn(10 * 24 * HOUR),
  eventUrl: '',
  type: 'food',
  counted: true,
  hosts: [{ id: '1', name: 'Host' }],
  ...over,
});
const hosts = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const opening = (spots: number): Opening => ({
  eventId: '1',
  spots,
  version: 1,
});
const request = (
  status: CohostStatus,
  meetupMemberId = '7',
): CohostRequest => ({
  id: meetupMemberId,
  eventId: '1',
  meetupMemberId,
  memberName: 'Ann',
  note: null,
  status,
  decisionNote: null,
  decidedBy: null,
  failure: null,
  baseline: null,
  leaving: null,
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
});

describe('spotsLeft', () => {
  it('is what the host opened, while there is room', () => {
    expect(spotsLeft(event(), opening(2), [])).toBe(2);
    expect(spotsLeft(event(), opening(0), [])).toBe(0);
  });

  it('never goes past 5 hosts', () => {
    const four = event({ hosts: hosts('1', '2', '3', '4') });
    expect(spotsLeft(four, opening(3), [])).toBe(1);
    const six = event({ hosts: hosts('1', '2', '3', '4', '5', '6') });
    expect(spotsLeft(six, opening(3), [])).toBe(0);
  });

  it.each<CohostStatus>(['accepting', 'accepted', 'needs_hand', 'removing'])(
    '%s uses a spot',
    (status) => {
      expect(spotsLeft(event(), opening(2), [request(status)])).toBe(1);
    },
  );

  it.each<CohostStatus>([
    'pending',
    'declined',
    'withdrawn',
    'stepped_down',
    'removed',
  ])('%s does not', (status) => {
    expect(spotsLeft(event(), opening(2), [request(status)])).toBe(2);
  });

  it('does not count an accepted co-host already listed twice', () => {
    const listed = event({ hosts: hosts('1', '2', '3', '7') });
    // 4 of 5 hosts, one of the 2 spots used: 1 left, not 0.
    expect(spotsLeft(listed, opening(2), [request('accepted')])).toBe(1);
    // Not listed yet: they are the fifth.
    const waiting = event({ hosts: hosts('1', '2', '3', '4') });
    expect(spotsLeft(waiting, opening(2), [request('needs_hand')])).toBe(0);
  });

  it('is never below 0, and ignores other events’ requests', () => {
    expect(spotsLeft(event(), opening(0), [request('accepted')])).toBe(0);
    expect(
      spotsLeft(event(), opening(1), [
        { ...request('accepted'), eventId: '2' },
      ]),
    ).toBe(1);
  });
});

describe('maxSpots', () => {
  it('leaves room for the hosts who are there', () => {
    expect(maxSpots(event(), [])).toBe(4);
    expect(maxSpots(event({ hosts: hosts('1', '2', '3') }), [])).toBe(2);
    expect(
      maxSpots(event({ hosts: hosts('1', '2', '3', '4', '5', '6') }), []),
    ).toBe(0);
    // Never more than the store takes, even with no host listed.
    expect(maxSpots(event({ hosts: [] }), [])).toBe(4);
  });

  it('counts a co-host taken on here as one of the spots', () => {
    const both = event({ hosts: hosts('1', '7') });
    expect(maxSpots(both, [request('accepted')])).toBe(4);
    expect(spotsLeft(both, opening(4), [request('accepted')])).toBe(3);
  });
});

describe('isOpen', () => {
  const at = (ms: number) =>
    isOpen(event({ dateTime: startsIn(ms) }), opening(1), [], NOW);

  it('closes 2 days before the start', () => {
    expect(at(48 * HOUR)).toBe(true);
    expect(at(48 * HOUR - MINUTE)).toBe(false);
    expect(at(-HOUR)).toBe(false);
  });

  it('is closed with no opening, no spot, a cancelled event or no date', () => {
    expect(isOpen(event(), undefined, [], NOW)).toBe(false);
    expect(isOpen(event(), opening(1), [request('accepted')], NOW)).toBe(false);
    expect(isOpen(event({ counted: false }), opening(1), [], NOW)).toBe(false);
    expect(isOpen(event({ dateTime: 'soon' }), opening(1), [], NOW)).toBe(
      false,
    );
  });
});

describe('hasLapsed', () => {
  const at = (ms: number, status: CohostStatus = 'pending') =>
    hasLapsed(request(status), event({ dateTime: startsIn(ms) }), NOW);

  it('closes a waiting request a day before the start', () => {
    expect(at(24 * HOUR)).toBe(false);
    expect(at(24 * HOUR - MINUTE)).toBe(true);
    expect(at(-HOUR)).toBe(true);
  });

  it('closes it when the event is cancelled or gone', () => {
    expect(hasLapsed(request('pending'), undefined, NOW)).toBe(true);
    expect(hasLapsed(request('pending'), event({ counted: false }), NOW)).toBe(
      true,
    );
  });

  it('is only about waiting requests', () => {
    expect(at(HOUR, 'accepted')).toBe(false);
    expect(hasLapsed(request('declined'), undefined, NOW)).toBe(false);
  });
});

describe('closedForGood', () => {
  const changed = (ago: number, status: CohostStatus = 'pending') => ({
    ...request(status),
    updatedAt: new Date(NOW.getTime() - ago),
  });

  it('is a lapsed request nobody touched for 10 minutes', () => {
    expect(closedForGood(changed(10 * MINUTE), undefined, NOW)).toBe(true);
    expect(closedForGood(changed(9 * MINUTE), undefined, NOW)).toBe(false);
    expect(closedForGood(changed(HOUR), event(), NOW)).toBe(false);
    expect(closedForGood(changed(HOUR, 'accepted'), undefined, NOW)).toBe(
      false,
    );
  });
});

describe('volunteerBlock', () => {
  const ready: VolunteerFacts = {
    isHost: false,
    attended: 3,
    quizPassed: true,
    suspended: false,
    banned: false,
  };
  const block = (over: Partial<VolunteerFacts> = {}, open = true) =>
    volunteerBlock({ ...ready, ...over }, event(), '7', open);

  it('lets a ready member through', () => {
    expect(block()).toBeUndefined();
  });

  it('needs 3 events and the quiz', () => {
    expect(block({ attended: 2 })).toBe('not-ready');
    expect(block({ quizPassed: false })).toBe('not-ready');
  });

  it('a host skips both, even when they cannot be read', () => {
    expect(
      block({ isHost: true, attended: undefined, quizPassed: undefined }),
    ).toBeUndefined();
    expect(block({ isHost: true, attended: 0 })).toBeUndefined();
  });

  it.each(['attended', 'quizPassed', 'suspended', 'banned'] as const)(
    '%s that could not be read is unavailable, never a pass',
    (fact) => {
      expect(block({ [fact]: undefined })).toBe('unavailable');
    },
  );

  it.each(['suspended', 'banned'] as const)('refuses someone %s', (fact) => {
    expect(block({ [fact]: true })).toBe(fact);
    expect(block({ [fact]: true, isHost: true })).toBe(fact);
    expect(block({ [fact]: undefined, isHost: true })).toBe('unavailable');
  });

  it('refuses a host of the event, and a closed event', () => {
    expect(volunteerBlock(ready, event(), '1', true)).toBe('already-host');
    expect(block({}, false)).toBe('closed');
  });
});
