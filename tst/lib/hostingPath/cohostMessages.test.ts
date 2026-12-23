import { describe, expect, it, vi } from 'vitest';

import {
  CohostMessageDeps,
  CohostNews,
  tellCohosts,
} from '../../../src/lib/hostingPath/cohostMessages.js';

const LINK = 'https://example.org/host/path/cohost/request?id=7';
const EVENT = { title: 'Sample dinner' };

function setup(over: Pick<Partial<CohostMessageDeps>, 'firstInAWhile'> = {}) {
  const taken = new Set<string>();
  const sent: { to: string; text: string }[] = [];
  const deps = {
    discordIdFor: vi.fn(async (id: string): Promise<string | undefined> => {
      return `d${id}`;
    }),
    send: vi.fn(async (to: string, text: string): Promise<unknown> => {
      sent.push({ to, text });
      return undefined;
    }),
    firstInAWhile: vi.fn(async (key: string) => {
      const first = !taken.has(key);
      taken.add(key);
      return first;
    }),
    ...over,
  };
  return { deps, sent };
}

describe('tellCohosts', () => {
  it('names the event and links to the request', async () => {
    const { deps, sent } = setup();
    await tellCohosts(deps, 'volunteered', EVENT, LINK, ['1', '2', '1']);
    const text = `Someone volunteered to co-host "Sample dinner". See their request: ${LINK}`;
    expect(sent).toEqual([
      { to: 'd1', text },
      { to: 'd2', text },
    ]);
  });

  it('every kind has its own text with the event and the link', async () => {
    const kinds: Record<CohostNews, true> = {
      volunteered: true,
      withdrawn: true,
      accepted: true,
      declined: true,
      commented: true,
      'stepped-down': true,
      removed: true,
    };
    const { deps, sent } = setup();
    await Promise.all(
      Object.keys(kinds).map((news) =>
        tellCohosts(deps, news as CohostNews, EVENT, LINK, ['1']),
      ),
    );
    expect(new Set(sent.map((s) => s.text)).size).toBe(7);
    sent.forEach(({ text }) => {
      expect(text).toContain('"Sample dinner"');
      expect(text.endsWith(LINK)).toBe(true);
    });
  });

  it('escapes Markdown and mentions in the title, on one line', async () => {
    const { deps, sent } = setup();
    const title = '**Free**\n[x](http://e) @everyone <@&123456789012345678>';
    await tellCohosts(deps, 'accepted', { title }, LINK, ['1']);
    const { text } = sent[0];
    expect(text).toContain('\\*\\*Free\\*\\* \\[x]');
    expect(text).not.toMatch(/@everyone|<@&\d/);
    expect(text).not.toContain('\n');
  });

  it('someone without a linked Discord, or a closed inbox, stops nobody else', async () => {
    const { deps, sent } = setup();
    deps.discordIdFor.mockImplementation(async (id) => {
      if (id === '2') {
        throw new Error('database down for 2');
      }
      return id === '1' ? undefined : `d${id}`;
    });
    deps.send.mockImplementationOnce(async () => {
      throw new Error('Cannot send messages to d3');
    });
    await expect(
      tellCohosts(deps, 'withdrawn', EVENT, LINK, ['1', '2', '3', '4']),
    ).resolves.toBeUndefined();
    expect(sent.map((s) => s.to)).toEqual(['d4']);
  });

  it('five comments in a minute send one message, per person and request', async () => {
    const { deps, sent } = setup();
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      await tellCohosts(deps, 'commented', EVENT, LINK, ['1', '2']);
    }
    expect(sent.map((s) => s.to)).toEqual(['d1', 'd2']);
    await tellCohosts(deps, 'commented', EVENT, `${LINK}0`, ['1']);
    // Anything but a comment is never held back.
    await tellCohosts(deps, 'accepted', EVENT, LINK, ['1']);
    expect(sent).toHaveLength(4);
  });

  it('a comment is not sent when it cannot tell if one was sent already', async () => {
    const { deps, sent } = setup({
      firstInAWhile: async () => {
        throw new Error('redis down');
      },
    });
    await tellCohosts(deps, 'commented', EVENT, LINK, ['1']);
    expect(sent).toEqual([]);
  });
});
