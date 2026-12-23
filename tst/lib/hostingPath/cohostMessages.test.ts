import { describe, expect, it, vi } from 'vitest';

import {
  CohostMessageDeps,
  CohostNews,
  tellCohosts,
} from '../../../src/lib/hostingPath/cohostMessages.js';

const LINK = 'https://example.org/host/path/cohost/request?id=7';
const EVENT = { id: '1', title: 'Sample dinner' };
const ACTOR = '900';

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
    await tellCohosts(deps, 'volunteered', EVENT, LINK, ['1', '2', '1'], ACTOR);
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
        tellCohosts(deps, news as CohostNews, EVENT, LINK, ['1'], ACTOR),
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
    await tellCohosts(
      deps,
      'accepted',
      { ...EVENT, title },
      LINK,
      ['1'],
      ACTOR,
    );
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
      tellCohosts(deps, 'withdrawn', EVENT, LINK, ['1', '2', '3', '4'], ACTOR),
    ).resolves.toBeUndefined();
    expect(sent.map((s) => s.to)).toEqual(['d4']);
  });

  it.each(['volunteered', 'withdrawn', 'commented'] as const)(
    '%s in a loop sends each person one message, whatever the request',
    async (news) => {
      const { deps, sent } = setup();
      for (let i = 0; i < 5; i += 1) {
        // Volunteering again makes a new request, so a new link.
        // eslint-disable-next-line no-await-in-loop -- one after another
        await tellCohosts(deps, news, EVENT, LINK + i, ['1', '2'], ACTOR);
      }
      expect(sent.map((s) => s.to)).toEqual(['d1', 'd2']);
      // Another event, or someone else acting, is other news.
      await tellCohosts(deps, news, { ...EVENT, id: '2' }, LINK, ['1'], ACTOR);
      await tellCohosts(deps, news, EVENT, LINK, ['1'], '901');
      expect(sent).toHaveLength(4);
    },
  );

  it('one kind does not hold back another, and answers are never held back', async () => {
    const { deps, sent } = setup();
    const kinds: CohostNews[] = [
      'volunteered',
      'withdrawn',
      'commented',
      'accepted',
      'accepted',
      'declined',
      'declined',
      'removed',
      'removed',
      'stepped-down',
      'stepped-down',
    ];
    for (const news of kinds) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      await tellCohosts(deps, news, EVENT, LINK, ['1'], ACTOR);
    }
    expect(sent).toHaveLength(kinds.length);
  });

  it('is not sent when it cannot tell if one was sent already', async () => {
    const { deps, sent } = setup({
      firstInAWhile: async () => {
        throw new Error('redis down');
      },
    });
    await tellCohosts(deps, 'commented', EVENT, LINK, ['1'], ACTOR);
    await tellCohosts(deps, 'volunteered', EVENT, LINK, ['1'], ACTOR);
    expect(sent).toEqual([]);
  });
});
