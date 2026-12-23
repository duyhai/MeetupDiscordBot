import { afterEach, describe, expect, it, vi } from 'vitest';

import { FlagStage } from '../../../src/lib/features/flags.js';
import { featureService } from '../../../src/lib/features/service.js';
import { StoredFlag } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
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

/** The real flag service over a stored flag; `testers` is the beta list. */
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
    admission: attendeeAdmission(
      featureService(async () => ({ get, isTester })),
    ),
  };
}

describe('attendee admission, by the event-fees flag', () => {
  it('reads the event-fees flag and no other', async () => {
    const { admission, get } = admissionAt('on');
    await admission('4242', PAY);
    expect(get).toHaveBeenCalledWith('event-fees');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('off: nobody', async () => {
    const { admission } = admissionAt('off', 100, ['4242']);
    expect(await admission('4242', PAY)).toBe(false);
  });

  it('leadership: nobody, since a refused sign-in is never leadership', async () => {
    const { admission } = admissionAt('leadership', 100, ['4242']);
    expect(await admission('4242', PAY)).toBe(false);
  });

  it('beta: only the testers list', async () => {
    const { admission } = admissionAt('beta', 0, ['4242']);
    expect(await admission('4242', PAY)).toBe(true);
    expect(await admission('4243', PAY)).toBe(false);
  });

  it('percent: the people the percentage picks, and testers', async () => {
    expect(await admissionAt('percent', 0).admission('4242', PAY)).toBe(false);
    expect(await admissionAt('percent', 100).admission('4242', PAY)).toBe(true);
    expect(
      await admissionAt('percent', 0, ['4242']).admission('4242', PAY),
    ).toBe(true);
  });

  it('on: everyone', async () => {
    expect(await admissionAt('on').admission('4242', PAY)).toBe(true);
  });

  it('a flag store that cannot answer admits nobody', async () => {
    const admission = attendeeAdmission(
      featureService(async () => {
        throw new Error('postgres down');
      }),
    );
    expect(await admission('4242', PAY)).toBe(false);
  });
});

describe('the flag, end to end', () => {
  async function signInFromPayLink(stage: FlagStage, testers: string[] = []) {
    const audit = vi.fn().mockResolvedValue(true);
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees: admissionAt(stage, 0, testers).admission,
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

  it('flag off: a plain member from a pay link is refused exactly as before', async () => {
    const { done, sessions, audit } = await signInFromPayLink('off', [
      MEETUP_SELF.id,
    ]);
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
  });

  it('flag at Beta: a tester from a pay link gets an attendee session', async () => {
    const { done, sessions } = await signInFromPayLink('beta', [
      MEETUP_SELF.id,
    ]);
    expect(locationOf(done).pathname).toBe(PAY);
    expect(sessions).toHaveLength(1);
  });

  it('flag at Beta: someone not on the testers list is refused', async () => {
    const { done, sessions } = await signInFromPayLink('beta', ['9999']);
    expect(done.status).toBe(403);
    expect(sessions).toEqual([]);
  });
});
