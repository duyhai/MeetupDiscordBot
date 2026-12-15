import { describe, expect, it } from 'vitest';

import { PUBLIC_APP_ORIGIN } from '../../src/constants.js';
import {
  GUEST_HOST_EVENT_DESCRIPTION,
  createEventTemplate,
} from '../../src/templates/createEventTemplate.js';

describe('guest-host event template', () => {
  it('has no bit.ly links (Meetup flags them as spam)', () => {
    expect(GUEST_HOST_EVENT_DESCRIPTION).not.toMatch(/bit\.ly/i);
    expect(createEventTemplate.description).not.toMatch(/bit\.ly/i);
  });

  it('links rules, no-show policy, wiki and hosting guide on the full https origin', () => {
    expect(PUBLIC_APP_ORIGIN).toMatch(/^https:\/\//);
    for (const path of ['/rules', '/noshow', '/wiki', '/guest-host']) {
      const url = `${PUBLIC_APP_ORIGIN}${path}`;
      expect(GUEST_HOST_EVENT_DESCRIPTION, path).toContain(`[${url}](${url})`);
    }
  });

  it('puts no punctuation directly after a link', () => {
    expect(GUEST_HOST_EVENT_DESCRIPTION).not.toMatch(/\]\([^)]+\)[.,;:!?]/);
  });

  it('keeps the rest of the text', () => {
    expect(GUEST_HOST_EVENT_DESCRIPTION).toContain(
      '* Read our Community Rules: [',
    );
    expect(GUEST_HOST_EVENT_DESCRIPTION).toContain(
      'For more details on our Attendance & No-Show Policy go to [',
    );
    expect(GUEST_HOST_EVENT_DESCRIPTION).toContain('* Find out more: [');
    expect(GUEST_HOST_EVENT_DESCRIPTION).toContain(
      '* Learn how to become a Guest Host: [',
    );
    expect(GUEST_HOST_EVENT_DESCRIPTION).toContain(
      '* Join the Discord: [http://discord.gg/15genasian](http://discord.gg/15genasian)',
    );
  });
});
