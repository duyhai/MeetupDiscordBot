import { describe, expect, it } from 'vitest';

import {
  HOST_LINK_COOKIE,
  linkProofCookie,
  openLinkProof,
} from '../../../src/web/host/linkProof.js';
import { sealOAuthCookie } from '../../../src/web/oauthCookie.js';
import { parseCookies } from '../../../src/web/cookies.js';

const SECRET = 's'.repeat(48);
const NOW = 1_000_000;
const PROOF = {
  state: `host-${'a'.repeat(43)}`,
  discordUserId: '123456789012345678',
  discordName: 'Dee; "Sample" 🙂',
  next: '/host/wrapped',
};
const valueOf = (line: string) =>
  parseCookies(line.split(';')[0]).get(HOST_LINK_COOKIE) ?? '';

describe('the link cookie', () => {
  it('goes to the whole site, HTTPS only, out of reach of scripts and other subdomains', () => {
    const line = linkProofCookie(PROOF, SECRET, NOW);
    expect(line.startsWith('__Host-host_link=')).toBe(true);
    for (const part of [
      'Path=/',
      'HttpOnly',
      'Secure',
      'SameSite=Lax',
      'Max-Age=900',
    ]) {
      expect(line.split('; ')).toContain(part);
    }
    expect(line).not.toContain('Domain');
  });

  it('opens as what was sealed, for 15 minutes', () => {
    const value = valueOf(linkProofCookie(PROOF, SECRET, NOW));
    expect(openLinkProof(value, SECRET, NOW)).toEqual(PROOF);
    expect(openLinkProof(value, SECRET, NOW + 15 * 60_000 - 1)).toEqual(PROOF);
    expect(openLinkProof(value, SECRET, NOW + 15 * 60_000)).toBeUndefined();
  });

  it('refuses a changed value, another secret, and any other cookie of ours', () => {
    const value = valueOf(linkProofCookie(PROOF, SECRET, NOW));
    expect(openLinkProof(`${value}x`, SECRET, NOW)).toBeUndefined();
    expect(openLinkProof(value, 't'.repeat(48), NOW)).toBeUndefined();
    const verifier = JSON.stringify({ d: PROOF.discordUserId, n: 'Dee' });
    for (const domain of ['oauth', 'host-oauth']) {
      const other = sealOAuthCookie(
        { state: PROOF.state, verifier, expiresAt: NOW + 1000 },
        SECRET,
        domain,
      );
      expect(openLinkProof(other, SECRET, NOW)).toBeUndefined();
    }
  });

  it('drops a way back that is not on the host site', () => {
    const line = linkProofCookie(
      { ...PROOF, next: 'https://example.com/' },
      SECRET,
      NOW,
    );
    expect(openLinkProof(valueOf(line), SECRET, NOW)?.next).toBeUndefined();
  });
});
