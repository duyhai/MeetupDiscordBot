import { describe, expect, it } from 'vitest';

import {
  countByStatus,
  readRoster,
  standingOf,
} from '../../../../src/lib/client/meetup/groupRoster.js';
import {
  MEMBERSHIP_STATUSES,
  MeetupGroupMember,
} from '../../../../src/lib/client/meetup/types.js';

const person = (id: string, status?: string | null): MeetupGroupMember => ({
  id,
  name: 'Sample Person',
  username: null,
  memberPhoto: null,
  status,
});

describe('standingOf', () => {
  it.each(MEMBERSHIP_STATUSES)('%s is a clear answer', (status) => {
    expect(standingOf(status)).toBe(
      status === 'ACTIVE' || status === 'LEADER' ? 'in' : 'out',
    );
  });

  it.each([undefined, null, '', 'active', 'SOMETHING_NEW'])(
    '%j is unknown, never in or out',
    (status) => {
      expect(standingOf(status)).toBe('unknown');
    },
  );
});

describe('readRoster', () => {
  it('counts someone listed twice once, by the row nearest to the group', () => {
    const rows = [
      person('1', 'REMOVED'),
      person(' 1 ', 'ACTIVE'),
      person('2', null),
      person('2', 'BLOCKED'),
      person('3', 'LEADER'),
      person('3', null),
    ];
    for (const roster of [rows, [...rows].reverse()]) {
      const people = readRoster(roster);
      expect(
        Object.fromEntries([...people].map(([id, p]) => [id, p.standing])),
      ).toEqual({ 1: 'in', 2: 'unknown', 3: 'in' });
      expect(countByStatus(people)).toEqual({
        ACTIVE: 1,
        LEADER: 1,
        UNKNOWN: 1,
      });
    }
  });
});
