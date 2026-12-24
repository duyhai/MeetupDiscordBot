import { describe, expect, it, vi } from 'vitest';

import {
  KnownPeopleStore,
  listKnownPeople,
  saveKnownPeople,
} from '../../../src/lib/photoBackfill/service.js';
import {
  KNOWN_PEOPLE_RULES,
  PersonFacts,
  leftOutReasons,
} from '../../../src/lib/photoBackfill/types.js';

const NOW = new Date('2026-12-12T02:30:00Z');
const LEADER = '700000000000000001';

const person = (over: Partial<PersonFacts> = {}): PersonFacts => ({
  memberId: '1001',
  name: 'Sample One',
  events: 1,
  lastEvent: new Date('2026-11-01T02:00:00Z'),
  onFile: true,
  hasPhoto: true,
  photoChecked: false,
  banned: false,
  suspended: false,
  notSureAt: null,
  ...over,
});

describe('who is left off the list', () => {
  it('ships with the agreed defaults', () => {
    expect(KNOWN_PEOPLE_RULES).toEqual({
      activeMonths: 12,
      activeMinEvents: 1,
      leaveOffNoPhoto: true,
      leaveOffNotSure: true,
      leaveOffSuspended: false,
    });
  });

  it('someone who came once, has a photo and is in the group is on it', () => {
    expect(leftOutReasons(person(), true)).toEqual([]);
  });

  it('gives every reason that fits, the one to show first', () => {
    expect(
      leftOutReasons(
        person({
          banned: true,
          photoChecked: true,
          notSureAt: NOW,
          hasPhoto: false,
          events: 0,
          lastEvent: null,
        }),
        false,
      ),
    ).toEqual([
      'banned',
      'left-group',
      'already-checked',
      'not-sure',
      'no-photo',
      'no-recent-event',
    ]);
  });

  it('someone we hold nothing about is not on our list, whatever else', () => {
    const nobody = person({
      name: null,
      events: 0,
      lastEvent: null,
      onFile: false,
      hasPhoto: false,
    });
    expect(leftOutReasons(nobody, false)).toEqual(['not-on-our-list']);
    expect(leftOutReasons({ ...nobody, banned: true }, false)[0]).toBe(
      'banned',
    );
  });

  it('each default can be changed on its own', () => {
    const rules = KNOWN_PEOPLE_RULES;
    expect(
      leftOutReasons(person({ events: 1 }), true, {
        ...rules,
        activeMinEvents: 2,
      }),
    ).toEqual(['no-recent-event']);
    expect(
      leftOutReasons(person({ hasPhoto: false }), true, {
        ...rules,
        leaveOffNoPhoto: false,
      }),
    ).toEqual([]);
    expect(
      leftOutReasons(person({ notSureAt: NOW }), true, {
        ...rules,
        leaveOffNotSure: false,
      }),
    ).toEqual([]);
    const suspended = person({ suspended: true });
    expect(leftOutReasons(suspended, true)).toEqual([]);
    expect(
      leftOutReasons(suspended, true, { ...rules, leaveOffSuspended: true }),
    ).toEqual(['suspended']);
  });
});

function fakeStore(people: PersonFacts[]) {
  return {
    rules: KNOWN_PEOPLE_RULES,
    activePeople: vi.fn<KnownPeopleStore['activePeople']>(async () => people),
    save: vi.fn<KnownPeopleStore['save']>(async () => ({
      kind: 'nothing-new',
      alreadyChecked: [],
    })),
  };
}

describe('making the list', () => {
  it('splits people into the list and the left out, who are never named', async () => {
    const store = fakeStore([
      person(),
      person({ memberId: '1002', name: 'Sample Two' }),
      person({ memberId: '1003', name: 'Sample Three', banned: true }),
      person({ memberId: '1004', name: 'Sample Four', notSureAt: NOW }),
    ]);
    const membersInGroup = vi.fn(async () => new Set(['1001', '1003', '1004']));
    const list = await listKnownPeople({ store, membersInGroup, now: NOW });
    expect(list.people).toEqual([
      {
        memberId: '1001',
        name: 'Sample One',
        events: 1,
        lastEvent: new Date('2026-11-01T02:00:00Z'),
      },
    ]);
    expect(list.leftOut).toEqual([
      { memberId: '1002', reasons: ['left-group'], notSureAt: null },
      { memberId: '1003', reasons: ['banned'], notSureAt: null },
      { memberId: '1004', reasons: ['not-sure'], notSureAt: NOW },
    ]);
    expect(JSON.stringify(list.leftOut)).not.toContain('Sample');
    expect(membersInGroup).toHaveBeenCalledWith([
      '1001',
      '1002',
      '1003',
      '1004',
    ]);
  });

  it('makes no list when Meetup cannot be read', async () => {
    await expect(
      listKnownPeople({
        store: fakeStore([person()]),
        membersInGroup: async () => {
          throw new Error('no answer');
        },
        now: NOW,
      }),
    ).rejects.toThrow('no answer');
  });

  it('asks Meetup nothing when nobody was active', async () => {
    const membersInGroup = vi.fn(async () => new Set<string>());
    const list = await listKnownPeople({
      store: fakeStore([]),
      membersInGroup,
      now: NOW,
    });
    expect(list).toEqual({ people: [], leftOut: [] });
    expect(membersInGroup).not.toHaveBeenCalled();
  });
});

describe('saving', () => {
  it('asks Meetup about the marked people before the store is touched', async () => {
    const store = fakeStore([]);
    const inGroup = new Set(['1001']);
    const membersInGroup = vi.fn(async () => {
      expect(store.save).not.toHaveBeenCalled();
      return inGroup;
    });
    await saveKnownPeople({
      store,
      membersInGroup,
      leaderDiscordId: LEADER,
      memberIds: ['1001', '1002', '1001'],
      now: NOW,
    });
    expect(membersInGroup).toHaveBeenCalledWith(['1001', '1002']);
    expect(store.save).toHaveBeenCalledWith({
      leaderDiscordId: LEADER,
      memberIds: ['1001', '1002'],
      inGroup,
      now: NOW,
    });
  });

  it('saves nothing when Meetup cannot be read', async () => {
    const store = fakeStore([]);
    await expect(
      saveKnownPeople({
        store,
        membersInGroup: async () => {
          throw new Error('no answer');
        },
        leaderDiscordId: LEADER,
        memberIds: ['1001'],
        now: NOW,
      }),
    ).rejects.toThrow('no answer');
    expect(store.save).not.toHaveBeenCalled();
  });

  it('asks Meetup only about ids that can be a member', async () => {
    const membersInGroup = vi.fn(async () => new Set<string>());
    await saveKnownPeople({
      store: fakeStore([]),
      membersInGroup,
      leaderDiscordId: LEADER,
      memberIds: ['1001', 'x', '01001'],
      now: NOW,
    });
    expect(membersInGroup).toHaveBeenCalledWith(['1001']);
  });
});
