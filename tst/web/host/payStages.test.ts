import { describe, expect, it } from 'vitest';

import {
  FLAG_STAGES,
  FlagStage,
  bucketOf,
} from '../../../src/lib/features/flags.js';
import { featureService } from '../../../src/lib/features/service.js';
import { attendeeAdmission } from '../../../src/web/host/hostDeps.js';
import { payVisibility } from '../../../src/web/host/payRoutes.js';
import {
  EVENT_ID,
  SLUG,
  eventFacts,
  fakeRsvps,
  sampleFee,
} from './feeFakes.js';

/**
 * What each stage of the event-fees flag opens, over the REAL feature
 * service (only its store is a fake): the pay page's flag check and the
 * attendee admission. These tables are the ones in the PR description; a
 * change to either is a change to who can see where a host is paid.
 */
const PAY = `/host/pay/${SLUG}`;
const HOST = '7001';
const TESTER_HOST = '7002';
const LEADER = '6001';
const TESTER = '6002';
const PLAIN = '6003';
const TESTERS = [TESTER, TESTER_HOST];

/** Two plain members on either side of a 50% roll-out, found by the real hash. */
const ids = Array.from({ length: 400 }, (_, i) => String(8000 + i));
const IN_HALF = ids.find((id) => bucketOf('event-fees', id) < 50) ?? '';
const OUT_HALF = ids.find((id) => bucketOf('event-fees', id) >= 50) ?? '';

function serviceAt(stage: FlagStage, percent = 0) {
  return featureService(async () => ({
    get: async () => ({
      key: 'event-fees' as const,
      stage,
      percent,
      version: 1,
      changedBy: null,
      changedAt: null,
    }),
    isTester: async (id: string) => TESTERS.includes(id),
  }));
}

type Who = 'signed out' | 'leadership' | 'tester' | 'plain member';
const viewers: Record<
  Who,
  { meetupMemberId: string; leadership: boolean } | undefined
> = {
  'signed out': undefined,
  leadership: { meetupMemberId: LEADER, leadership: true },
  tester: { meetupMemberId: TESTER, leadership: false },
  'plain member': { meetupMemberId: PLAIN, leadership: false },
};

async function pageTable(stage: FlagStage, percent: number, hostId: string) {
  const visible = payVisibility(serviceAt(stage, percent));
  const row: Record<string, boolean> = {};
  for (const who of Object.keys(viewers) as Who[]) {
    // eslint-disable-next-line no-await-in-loop
    row[who] = await visible(viewers[who], hostId);
  }
  return row;
}

describe('the pay page at each stage of the flag', () => {
  const nobody = {
    'signed out': false,
    leadership: false,
    tester: false,
    'plain member': false,
  };
  const everyone = {
    'signed out': true,
    leadership: true,
    tester: true,
    'plain member': true,
  };

  it('the stages are the five this table covers', () => {
    expect([...FLAG_STAGES]).toEqual([
      'off',
      'leadership',
      'beta',
      'percent',
      'on',
    ]);
  });

  it('Off: nobody, whoever the host is', async () => {
    expect(await pageTable('off', 100, HOST)).toEqual(nobody);
    expect(await pageTable('off', 100, TESTER_HOST)).toEqual(nobody);
  });

  it('Leadership: signed-in leadership only; a tester, a plain member and a visitor get no page', async () => {
    const only = { ...nobody, leadership: true };
    expect(await pageTable('leadership', 100, HOST)).toEqual(only);
    // Nor does the host being a tester, or in leadership themselves, open it:
    // the host is asked about as a plain member.
    expect(await pageTable('leadership', 100, TESTER_HOST)).toEqual(only);
    expect(await pageTable('leadership', 100, LEADER)).toEqual(only);
  });

  it('Beta: leadership and testers; and everyone, signed out included, when the host is a tester', async () => {
    expect(await pageTable('beta', 100, HOST)).toEqual({
      ...nobody,
      leadership: true,
      tester: true,
    });
    expect(await pageTable('beta', 100, TESTER_HOST)).toEqual(everyone);
  });

  it('Percent: leadership, testers and the people the percentage picks; everyone when it picks the host', async () => {
    expect(IN_HALF).not.toBe('');
    expect(OUT_HALF).not.toBe('');
    expect(await pageTable('percent', 0, HOST)).toEqual({
      ...nobody,
      leadership: true,
      tester: true,
    });
    expect(await pageTable('percent', 50, OUT_HALF)).toEqual({
      ...nobody,
      leadership: true,
      tester: true,
    });
    const half = payVisibility(serviceAt('percent', 50));
    expect(
      await half({ meetupMemberId: IN_HALF, leadership: false }, OUT_HALF),
    ).toBe(true);
    expect(
      await half({ meetupMemberId: OUT_HALF, leadership: false }, OUT_HALF),
    ).toBe(false);
    expect(await pageTable('percent', 50, IN_HALF)).toEqual(everyone);
    expect(await pageTable('percent', 50, TESTER_HOST)).toEqual(everyone);
    expect(await pageTable('percent', 100, HOST)).toEqual(everyone);
  });

  it('On: everyone with the link', async () => {
    expect(await pageTable('on', 0, HOST)).toEqual(everyone);
  });

  it('a store that is down is an outage at every stage, never "no page"', async () => {
    const down = featureService(
      async () => {
        throw new Error('postgres down');
      },
      { deadlineMs: 20 },
    );
    await expect(
      payVisibility(down)(viewers.leadership, HOST),
    ).rejects.toThrow();
    await expect(payVisibility(down)(undefined, HOST)).rejects.toThrow();
  });
});

describe('who can hold an attendee session at each stage of the flag', () => {
  /** Everyone asked about is going to the event. */
  const going = [LEADER, TESTER, PLAIN, IN_HALF, OUT_HALF];
  async function admitted(stage: FlagStage, percent: number, hostId: string) {
    const admission = attendeeAdmission({
      fees: async () => ({
        feeBySlug: async () => sampleFee({ hostMemberId: hostId }),
        paymentOf: async () => undefined,
      }),
      rsvps: fakeRsvps({
        [EVENT_ID]: eventFacts({
          hosts: [{ meetupMemberId: hostId, name: 'Sample Dee' }],
          rsvps: going.map((meetupMemberId) => ({
            meetupMemberId,
            name: 'Sample Ann',
            status: 'going' as const,
            guests: 0,
          })),
        }),
      }),
      features: serviceAt(stage, percent),
    });
    const out: string[] = [];
    for (const id of going) {
      // eslint-disable-next-line no-await-in-loop
      if (await admission(id, PAY)) {
        out.push(id);
      }
    }
    return out;
  }

  it('Off: nobody', async () => {
    expect(await admitted('off', 100, TESTER_HOST)).toEqual([]);
  });

  it('Leadership: no attendee sessions at all, even for someone in leadership or a tester', async () => {
    // An attendee is asked about as a plain member: leadership comes from
    // the dashboard's own role, which an attendee does not have.
    expect(await admitted('leadership', 100, HOST)).toEqual([]);
    expect(await admitted('leadership', 100, TESTER_HOST)).toEqual([]);
    expect(await admitted('leadership', 100, LEADER)).toEqual([]);
  });

  it('Beta: testers; and everyone going when the host is a tester', async () => {
    expect(await admitted('beta', 100, HOST)).toEqual([TESTER]);
    expect(await admitted('beta', 100, TESTER_HOST)).toEqual(going);
  });

  it('Percent: testers and the people it picks; everyone going when it picks the host', async () => {
    expect(await admitted('percent', 0, HOST)).toEqual([TESTER]);
    const half = await admitted('percent', 50, OUT_HALF);
    expect(half).toContain(TESTER);
    expect(half).toContain(IN_HALF);
    expect(half).not.toContain(OUT_HALF);
    expect(await admitted('percent', 50, IN_HALF)).toEqual(going);
  });

  it('On: everyone going', async () => {
    expect(await admitted('on', 0, HOST)).toEqual(going);
  });
});
