import { afterEach, describe, expect, it, vi } from 'vitest';

import { FlagStage } from '../../../src/lib/features/flags.js';
import { StoredFlag } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import * as hostDeps from '../../../src/web/host/hostDeps.js';
import { attendeeAdmission } from '../../../src/web/host/hostDeps.js';
import {
  MEETUP_SELF,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from './hostHarness.js';

afterEach(closeServers);

const PAY = '/host/pay/k3x9mm';

/** Admission over a stored flag; `testers` is the beta list. */
function admissionAt(stage: FlagStage, percent = 0, testers: string[] = []) {
  const stored: StoredFlag = {
    key: 'event-fees',
    stage,
    percent,
    version: 1,
    changedBy: null,
    changedAt: null,
  };
  const get = vi.fn(async () => stored);
  const isTester = vi.fn(async (id: string) => testers.includes(id));
  return {
    get,
    isTester,
    admission: attendeeAdmission(async () => ({ get, isTester })),
  };
}

describe('attendee admission', () => {
  it('has no switch that could widen it: the clamp is the function itself', () => {
    // A constant set to false once meant "testers at every stage, Off
    // included". The pay page's PR replaces the function instead.
    expect(Object.keys(hostDeps)).not.toContain('ATTENDEES_TESTERS_ONLY');
  });

  it('asks the testers list only when the flag is at Beta', async () => {
    for (const stage of ['off', 'leadership', 'percent', 'on'] as const) {
      const { admission, isTester } = admissionAt(stage, 100, ['4242']);
      // eslint-disable-next-line no-await-in-loop
      expect(await admission('4242', PAY)).toBe(false);
      expect(isTester).not.toHaveBeenCalled();
    }
  });

  it('reads the event-fees flag and no other', async () => {
    const { admission, get } = admissionAt('beta', 0, ['4242']);
    await admission('4242', PAY);
    expect(get).toHaveBeenCalledWith('event-fees');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('beta: only the testers list', async () => {
    const { admission } = admissionAt('beta', 0, ['4242']);
    expect(await admission('4242', PAY)).toBe(true);
    expect(await admission('4243', PAY)).toBe(false);
  });

  it.each([
    ['off', 0],
    ['off', 100],
    ['leadership', 100],
    ['percent', 0],
    ['percent', 50],
    ['percent', 100],
    ['on', 0],
    ['on', 100],
  ] as const)(
    '%s at %i percent admits nobody, on the testers list or not',
    async (stage, percent) => {
      const { admission } = admissionAt(stage, percent, ['4242']);
      expect(await admission('4242', PAY)).toBe(false);
      expect(await admission('4243', PAY)).toBe(false);
      // Every member id the percentage could pick.
      const picked = await Promise.all(
        Array.from({ length: 200 }, (_, i) => admission(String(i + 1), PAY)),
      );
      expect(picked.filter(Boolean)).toEqual([]);
    },
  );

  it('only a pay address is ever admitted', async () => {
    const { admission, get } = admissionAt('beta', 0, ['4242']);
    for (const path of ['/host', '/host/calendar', '/host/pay/K3X9MM', '']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await admission('4242', path)).toBe(false);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('a flag store that cannot answer rejects: an outage is not a "no"', async () => {
    const admission = attendeeAdmission(async () => {
      throw new Error('postgres down');
    });
    await expect(admission('4242', PAY)).rejects.toThrow();
  });

  it('a flag store that never answers rejects within the deadline', async () => {
    const admission = attendeeAdmission(
      async () => new Promise<never>(() => undefined),
      20,
    );
    await expect(admission('4242', PAY)).rejects.toThrow();
  });
});

describe('the flag, end to end', () => {
  async function signInFromPayLink(
    attendees: ReturnType<typeof attendeeAdmission>,
  ) {
    const audit = vi.fn().mockResolvedValue(true);
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees,
      audit,
    });
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(PAY)}`,
    );
    const state = locationOf(start).searchParams.get('state') ?? '';
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set(
        'Cookie',
        [
          setCookie(start, 'host_oauth_meetup'),
          setCookie(start, 'host_next'),
        ].join('; '),
      );
    const sessions = [...cache.values.keys()].filter((key) =>
      key.startsWith('host-session-'),
    );
    return { done, sessions, audit };
  }

  const refusedAsBefore = ({
    done,
    sessions,
    audit,
  }: Awaited<ReturnType<typeof signInFromPayLink>>) => {
    expect(done.status).toBe(403);
    expect(done.text).toContain(
      'Your Meetup account is not linked to Discord yet. Press Verify (Link Meetup ' +
        'Account) in our Discord server to link it, then sign in again.',
    );
    expect(setCookie(done, 'host_sid')).toBeUndefined();
    expect(sessions).toEqual([]);
    expect(audit).toHaveBeenCalledWith({
      title: 'Host dashboard sign-in refused',
      description: `Meetup member ${MEETUP_SELF.id} tried to sign in to the host dashboard (not-linked).`,
    });
  };

  it('flag off: a plain member from a pay link is refused exactly as before', async () => {
    refusedAsBefore(
      await signInFromPayLink(
        admissionAt('off', 0, [MEETUP_SELF.id]).admission,
      ),
    );
  });

  it.each(['percent', 'on'] as const)(
    'flag at %s: refused exactly as before, tester or not',
    async (stage) => {
      refusedAsBefore(
        await signInFromPayLink(
          admissionAt(stage, 100, [MEETUP_SELF.id]).admission,
        ),
      );
    },
  );

  it('flag at Beta: a tester from a pay link gets an attendee session', async () => {
    const { done, sessions } = await signInFromPayLink(
      admissionAt('beta', 0, [MEETUP_SELF.id]).admission,
    );
    expect(done.headers.location).toBe('/host/attendee');
    expect(sessions).toHaveLength(1);
  });

  it('flag at Beta: someone not on the testers list is refused', async () => {
    refusedAsBefore(
      await signInFromPayLink(admissionAt('beta', 0, ['9999']).admission),
    );
  });

  it('the flag store down at sign-in: refused, nobody is let in by an outage', async () => {
    refusedAsBefore(
      await signInFromPayLink(
        attendeeAdmission(async () => {
          throw new Error('postgres down');
        }),
      ),
    );
  });
});
