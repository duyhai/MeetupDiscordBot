import { describe, expect, it, vi } from 'vitest';

import {
  KNOWN_PEOPLE_PAGE,
  KnownPeopleStore,
  knownPeopleCounts,
  knownPeoplePage,
  listKnownPeople,
  samePeopleAgain,
  saveKnownPeople,
} from '../../../src/lib/photoBackfill/service.js';
import {
  KNOWN_PEOPLE_RULES,
  PersonFacts,
  leftOutReasons,
} from '../../../src/lib/photoBackfill/types.js';

const NOW = new Date('2026-12-12T02:30:00Z');
const LEADER = '700000000000000001';
const SEEN = new Map([['1001', 'print']]);

const person = (over: Partial<PersonFacts> = {}): PersonFacts => ({
  memberId: '1001',
  name: 'Sample One',
  events: 1,
  lastEvent: new Date('2026-11-01T02:00:00Z'),
  onFile: true,
  hasPhoto: true,
  photoOnMeetup: true,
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
    eventsRead: vi.fn<KnownPeopleStore['eventsRead']>(async () => 7),
    peopleById: vi.fn<KnownPeopleStore['peopleById']>(async (ids) =>
      people.filter((p) => ids.includes(p.memberId)),
    ),
    photoPrints: vi.fn<KnownPeopleStore['photoPrints']>(
      async (ids) =>
        new Map(ids.filter((id) => id !== '1999').map((id) => [id, `p${id}`])),
    ),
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
      leftOut: ['1003'],
      seenPhotos: SEEN,
      now: NOW,
    });
    expect(membersInGroup).toHaveBeenCalledWith(['1001', '1002']);
    expect(store.save).toHaveBeenCalledWith({
      leaderDiscordId: LEADER,
      memberIds: ['1001', '1002'],
      leftOut: ['1003'],
      inGroup,
      seenPhotos: SEEN,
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
        leftOut: [],
        seenPhotos: SEEN,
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
      leftOut: [],
      seenPhotos: SEEN,
      now: NOW,
    });
    expect(membersInGroup).toHaveBeenCalledWith(['1001']);
  });
});

describe('one page of people', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      person({ memberId: String(2000 + i), name: `Sample ${i}` }),
    );
  const inGroup = () =>
    vi.fn(async (ids: readonly string[]) => new Set<string>(ids));

  it('shows 50, in the list order, and asks Meetup only about them', async () => {
    const membersInGroup = inGroup();
    const page = await knownPeoplePage({
      store: fakeStore(many(120)),
      membersInGroup,
      skip: 50,
      now: NOW,
    });
    const ids = many(120)
      .slice(50, 100)
      .map((p) => p.memberId);
    expect(KNOWN_PEOPLE_PAGE).toBe(50);
    expect(page.people.map((p) => p.memberId)).toEqual(ids);
    expect(membersInGroup.mock.calls).toEqual([[ids]]);
    expect(page).toMatchObject({
      skip: 50,
      covers: 50,
      total: 120,
      goneIds: [],
    });
  });

  it('looks up which reading of the events it is from before who came', async () => {
    const store = fakeStore(many(1));
    const { eventsRead } = await knownPeoplePage({
      store,
      membersInGroup: inGroup(),
      skip: 0,
      now: NOW,
    });
    expect(eventsRead).toBe(7);
    // Asked at the same time, the older answer could be the list.
    expect(store.eventsRead.mock.invocationCallOrder[0]).toBeLessThan(
      store.activePeople.mock.invocationCallOrder[0],
    );
  });

  it('leaves out who left the group and says how many; someone without a usable photo has none', async () => {
    const page = await knownPeoplePage({
      store: fakeStore([
        person(),
        person({ memberId: '1002', banned: true }),
        person({ memberId: '1003' }),
        person({ memberId: '1999' }),
      ]),
      membersInGroup: async () => new Set(['1001', '1002', '1999']),
      skip: 0,
      now: NOW,
    });
    expect(page.people.map((p) => [p.memberId, p.photo])).toEqual([
      ['1001', 'p1001'],
      ['1999', null],
    ]);
    expect(page).toMatchObject({ covers: 3, total: 3, goneIds: ['1003'] });
  });

  it('names everyone who came lately and has a photo on Meetup, on any page, also when marked or when we hold no copy', async () => {
    const page = await knownPeoplePage({
      store: fakeStore([
        ...many(60),
        person({ memberId: '9001', photoChecked: true }),
        person({ memberId: '9002', notSureAt: NOW }),
        person({ memberId: '9003', banned: true }),
        person({ memberId: '9004', hasPhoto: false, photoOnMeetup: false }),
        person({ memberId: '9005', hasPhoto: false }),
      ]),
      membersInGroup: async () => new Set<string>(),
      skip: 50,
      now: NOW,
    });
    expect(page.cameWithPhoto).toEqual([
      ...many(60).map((p) => p.memberId),
      '9001',
      '9002',
      '9003',
      '9005',
    ]);
  });

  it('shows nobody when Meetup cannot be read, and asks nothing past the end', async () => {
    const store = fakeStore(many(3));
    await expect(
      knownPeoplePage({
        store,
        membersInGroup: async () => {
          throw new Error('no answer');
        },
        skip: 0,
        now: NOW,
      }),
    ).rejects.toThrow('no answer');
    const membersInGroup = inGroup();
    const end = await knownPeoplePage({
      store,
      membersInGroup,
      skip: 3,
      now: NOW,
    });
    expect(end).toMatchObject({ people: [], covers: 0, total: 3 });
    expect(membersInGroup).not.toHaveBeenCalled();
  });

  it('counts who waits, and who is left off only for having no photo', async () => {
    expect(
      await knownPeopleCounts({
        store: fakeStore([
          person(),
          person({ hasPhoto: false }),
          person({ hasPhoto: false, banned: true }),
          person({ photoChecked: true }),
        ]),
        now: NOW,
      }),
    ).toEqual({ waiting: 1, noPhoto: 1 });
  });

  it('the same people again: nobody new, nobody who dropped off, never more than a page', async () => {
    const store = fakeStore([
      ...many(60),
      person({ memberId: '1002', banned: true }),
    ]);
    const again = await samePeopleAgain({
      store,
      memberIds: ['1002', '2001', '2000', '2001', '2002', 'x', '99'],
      without: new Set(['2002']),
      now: NOW,
    });
    expect(again.map((p) => p.memberId)).toEqual(['2000', '2001']);
    const all = await samePeopleAgain({
      store,
      memberIds: many(60).map((p) => p.memberId),
      without: new Set(),
      now: NOW,
    });
    expect(all).toHaveLength(50);
  });

  it('a save of more than a page is refused before Meetup is asked', async () => {
    const membersInGroup = inGroup();
    await expect(
      saveKnownPeople({
        store: fakeStore([]),
        membersInGroup,
        leaderDiscordId: LEADER,
        memberIds: many(51).map((p) => p.memberId),
        leftOut: [],
        seenPhotos: SEEN,
        now: NOW,
      }),
    ).rejects.toThrow(RangeError);
    expect(membersInGroup).not.toHaveBeenCalled();
  });
});
