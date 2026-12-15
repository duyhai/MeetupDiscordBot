import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';

import {
  MeetupTokenResponseError,
  buildMeetupAuthUrl,
  exchangeMeetupCode,
  meetupRedirectUri,
} from '../../../../src/lib/client/oauth/providers.js';

afterEach(() => {
  nock.cleanAll();
});

describe('authorize URL construction', () => {
  it('builds the Meetup URL with state and scope', () => {
    const url = new URL(buildMeetupAuthUrl('state-abc'));
    expect(url.origin + url.pathname).toBe(
      'https://secure.meetup.com/oauth2/authorize',
    );
    expect(url.searchParams.get('state')).toBe('state-abc');
    expect(url.searchParams.get('scope')).toBe('basic');
  });
});

describe('meetupRedirectUri', () => {
  // Registered with Meetup: the move to 1.5genasians.org must not change it
  // (MEETUP_REDIRECT_ORIGIN unset keeps it on the herokuapp address).
  it.skipIf(Boolean(process.env.TS_NODE_DEBUG))(
    'is byte-identical to the URI registered before the domain move',
    () => {
      const callback =
        'https://meetup-discord-bot.herokuapp.com/connect/meetup/callback';
      expect(meetupRedirectUri()).toBe(
        `https://meetup-discord-bot.herokuapp.com/redirect/${Buffer.from(callback).toString('base64')}`,
      );
      expect(meetupRedirectUri()).toBe(
        'https://meetup-discord-bot.herokuapp.com/redirect/aHR0cHM6Ly9tZWV0dXAtZGlzY29yZC1ib3QuaGVyb2t1YXBwLmNvbS9jb25uZWN0L21lZXR1cC9jYWxsYmFjaw==',
      );
      expect(
        new URL(buildMeetupAuthUrl('s')).searchParams.get('redirect_uri'),
      ).toBe(meetupRedirectUri());
    },
  );
});

describe('exchangeMeetupCode', () => {
  it('POSTs credentials in the form body and maps the token response', async () => {
    let capturedBody = '';
    nock('https://secure.meetup.com')
      .post('/oauth2/access', (body) => {
        capturedBody = new URLSearchParams(
          body as Record<string, string>,
        ).toString();
        return true;
      })
      .reply(200, {
        access_token: 'meetup-access',
        refresh_token: 'meetup-refresh',
        expires_in: 3600,
      });

    const tokens = await exchangeMeetupCode('the-code');

    expect(capturedBody).toContain('grant_type=authorization_code');
    expect(capturedBody).toContain('code=the-code');
    expect(capturedBody).toContain('client_id=meetup-key');
    expect(capturedBody).toContain('client_secret=meetup-secret');
    expect(tokens.accessToken).toBe('meetup-access');
    expect(tokens.refreshToken).toBe('meetup-refresh');
    expect(tokens.expiresAt).toBeGreaterThan(Date.now());

    // Classic OAuth mismatch bug: the redirect_uri sent in the token
    // exchange must be byte-identical to the one in the authorize URL.
    const authorizeUrl = new URL(buildMeetupAuthUrl('state-abc'));
    const exchangeParams = new URLSearchParams(capturedBody);
    expect(exchangeParams.get('redirect_uri')).toBe(
      authorizeUrl.searchParams.get('redirect_uri'),
    );
  });

  it('throws a descriptive error on a non-2xx response', async () => {
    nock('https://secure.meetup.com')
      .post('/oauth2/access')
      .reply(400, { error: 'invalid_grant' });

    await expect(exchangeMeetupCode('bad-code')).rejects.toThrow(
      /Meetup token exchange failed/,
    );
  });

  it.each([
    ['is missing', { refresh_token: 'meetup-refresh', expires_in: 3600 }],
    [
      'is empty',
      { access_token: '', refresh_token: 'meetup-refresh', expires_in: 3600 },
    ],
  ])(
    'throws MeetupTokenResponseError when the access token %s',
    async (_name, body) => {
      nock('https://secure.meetup.com').post('/oauth2/access').reply(200, body);

      await expect(exchangeMeetupCode('the-code')).rejects.toBeInstanceOf(
        MeetupTokenResponseError,
      );
    },
  );
});
