import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../src/app.js';
import { createStaffLinkState } from '../../src/lib/client/oauth/state.js';
import { ApplicationCache } from '../../src/util/cache.js';
import {
  LoopbackClient,
  closeServers,
  serve,
} from '../setup/loopbackServer.js';

const ASKER = '100000000000000001';

let http: LoopbackClient;
beforeAll(async () => {
  http = await serve(app);
});
afterAll(closeServers);

describe('a link started on the staff dashboard', () => {
  it('goes on to the dashboard, with nothing exchanged or stored here', async () => {
    const state = await createStaffLinkState(ASKER, 'a'.repeat(64), 'home');
    // No nock: a token exchange here would fail the request.
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode`,
    );
    expect(res.status).toBe(302);
    const to = new URL(res.headers.location, 'https://sample.test');
    expect(to.pathname).toBe('/dashboard/link/meetup/complete');
    expect(to.searchParams.get('state')).toBe(state);
    expect(to.searchParams.get('code')).toBe('mcode');
    const cache = await ApplicationCache();
    expect(await cache.get(`${ASKER}-meetup-tokens`)).toBeUndefined();
  });

  it('a cancel at Meetup goes on to the dashboard too', async () => {
    const state = await createStaffLinkState(ASKER, 'a'.repeat(64), 'home');
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&error=access_denied`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=access_denied');
  });
});
