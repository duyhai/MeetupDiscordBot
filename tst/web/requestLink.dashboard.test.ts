import { afterEach, describe, expect, it } from 'vitest';

import { closeServers, makeApp, signIn } from './dashboardHarness.js';

afterEach(closeServers);

describe('the Dashboard button, staff dashboard hop', () => {
  it('a signed-in staff member goes to the queue, at the request card', async () => {
    const { req } = await makeApp();
    const sid = await signIn(req);
    const res = await req.get('/dashboard/request-link/17').set('Cookie', sid);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard/hosts/requests#request-17');
  });

  it('anyone else goes on to the host site hop, the same for any id', async () => {
    const { req } = await makeApp();
    for (const cookie of ['', 'dash_sid=forged.value']) {
      for (const id of ['17', '999999']) {
        // eslint-disable-next-line no-await-in-loop -- one request at a time
        const res = await req
          .get(`/dashboard/request-link/${id}`)
          .set('Cookie', cookie);
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(`/host/request-link/${id}`);
        // Signed-out: nothing is cleared or written.
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    }
  });

  it('a session that cannot be read counts as none', async () => {
    const { req, cache } = await makeApp();
    const sid = await signIn(req);
    cache.get = async () => {
      throw new Error('redis down');
    };
    const res = await req.get('/dashboard/request-link/17').set('Cookie', sid);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host/request-link/17');
  });

  it('a non-numeric id is a 404', async () => {
    const { req } = await makeApp();
    for (const id of ['0', 'abc', '17x', '1234567890123456789']) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await req.get(`/dashboard/request-link/${id}`);
      expect(res.status, id).toBe(404);
    }
  });
});
