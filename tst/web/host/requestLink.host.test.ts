import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import {
  DISCORD_USER,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

/** The request host fake: request 17 is 4242's (the harness host). */
const requestHost = () =>
  vi.fn(async (id: string) => {
    return id === '17' ? '4242' : undefined;
  });

const OTHER_HOST: HostResolution = {
  kind: 'host',
  meetupMemberId: '5353',
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  hostedCount: 2,
};

function expectChooser(res: { status: number; text: string }, id: string) {
  expect(res.status).toBe(200);
  expect(res.text).toContain(`Request #${id}`);
  expect(res.text).toContain(`href="/host/requests/${id}"`);
  expect(res.text).toContain(`href="/dashboard/hosts/requests#request-${id}"`);
}

describe('the Dashboard button, host site hop', () => {
  it("the request's own host goes to its page", async () => {
    const { req } = await makeHostApp({ requestHost: requestHost() });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host/request-link/17').set('Cookie', sid);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host/requests/17');
  });

  it('a signed-out visitor gets the chooser, with no request details', async () => {
    const lookup = requestHost();
    const { req } = await makeHostApp({ requestHost: lookup });
    const res = await req.get('/host/request-link/17');
    expectChooser(res, '17');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('another signed-in host gets the same chooser for a real and an unknown id', async () => {
    const { req } = await makeHostApp({
      requestHost: requestHost(),
      resolve: vi.fn().mockResolvedValue(OTHER_HOST),
    });
    const sid = await signInWithDiscord(req);
    const real = await req.get('/host/request-link/17').set('Cookie', sid);
    const unknown = await req.get('/host/request-link/18').set('Cookie', sid);
    expectChooser(real, '17');
    expectChooser(unknown, '18');
    // No existence leak: the two pages differ only by the number.
    const shape = (text: string, id: string) =>
      text
        .replaceAll(`#${id}`, '#N')
        .replaceAll(`/requests/${id}"`, '/requests/N"')
        .replaceAll(`request-${id}`, 'request-N')
        .replace(/nonce="[^"]+"/g, 'nonce=""');
    expect(shape(real.text, '17')).toBe(shape(unknown.text, '18'));
  });

  it('a member-role session is not sent to the host page', async () => {
    const { req } = await makeHostApp({
      requestHost: requestHost(),
      resolve: vi.fn().mockResolvedValue({
        kind: 'member',
        meetupMemberId: '4242',
        discordUserId: DISCORD_USER.id,
      } satisfies HostResolution),
    });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host/request-link/17').set('Cookie', sid);
    expectChooser(res, '17');
  });

  it('a failed lookup gets the chooser', async () => {
    const { req } = await makeHostApp({
      requestHost: vi.fn().mockRejectedValue(new Error('pg down')),
    });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host/request-link/17').set('Cookie', sid);
    expectChooser(res, '17');
  });

  it('a non-numeric id is a 404', async () => {
    const { req } = await makeHostApp({ requestHost: requestHost() });
    for (const id of ['0', 'abc', '17x', '1234567890123456789']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await req.get(`/host/request-link/${id}`);
      expect(res.status, id).toBe(404);
    }
  });
});
