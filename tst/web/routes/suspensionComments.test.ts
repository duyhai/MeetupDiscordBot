import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  SuspensionComment,
  SuspensionState,
} from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import {
  SUSPENSION_COMMENT_MAX,
  addSuspensionComment,
} from '../../../src/lib/suspensions/comment.js';
import { STYLE } from '../../../src/web/pages.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  COMMENT_MESSAGES,
  suspensionCommentsPath,
} from '../../../src/web/routes/suspensions.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSuspensionActions,
  fakeSuspensions,
  suspensionRow,
} from './pageFakes.js';

afterEach(closeServers);

const PAGE = '/dashboard/suspensions';
/** The harness's signed-in user. */
const USER = '123456789012345678';
const LEAD = '223456789012345678';
const KEY = '11111111-1111-4111-8111-111111111111';
const IDS: Record<SuspensionState, number> = {
  active: 12,
  past: 13,
  voided: 14,
};
const TABS = Object.entries(IDS) as [SuspensionState, number][];

const words = (body: string) =>
  body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const comment = (o: Partial<SuspensionComment> = {}): SuspensionComment => ({
  id: 1,
  recordId: 12,
  body: 'Rejoined the group',
  authorId: LEAD,
  // 7pm Pacific on Sep 22.
  createdAt: new Date('2026-09-23T02:00:00Z'),
  ...o,
});

/** The real addSuspensionComment over an in-memory store with the unique index's rule. */
async function setup(
  leader: boolean | Error = true,
  comments: SuspensionComment[] = [],
) {
  const reader = fakeSuspensions(
    {
      active: [suspensionRow({ id: 12, notes: 'the reason' })],
      past: [suspensionRow({ id: 13, notes: 'the reason' })],
      voided: [
        suspensionRow({
          id: 14,
          notes: 'the reason',
          voidedAt: new Date('2026-09-03T02:00:00Z'),
          voidedBy: LEAD,
        }),
      ],
    },
    [],
    [],
    [],
    0,
    comments,
  );
  const stored = new Map<string, { body: string; authorId: string }>();
  const addComment = vi.fn(
    async (c: {
      recordId: number;
      body: string;
      authorId: string;
      submissionKey: string;
    }) => {
      const key = JSON.stringify([
        c.recordId,
        c.authorId,
        c.submissionKey,
        c.body,
      ]);
      if (stored.has(key)) return 'duplicate' as const;
      stored.set(key, c);
      return 'added' as const;
    },
  );
  const isLeadership = vi.fn(async () => {
    if (leader instanceof Error) throw leader;
    return leader;
  });
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          suspensions: async () => reader,
          isLeadership,
          suspensionActions: {
            ...fakeSuspensionActions(),
            comment: (input) =>
              addSuspensionComment(
                { repository: async () => ({ addComment }) },
                input,
              ),
          },
          staffNames: async () => ({ [LEAD]: 'Hai <i>' }),
        }),
      }),
  });
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const get = (path: string) => req.get(path).set('Cookie', cookie);
  const post = (
    body: Record<string, unknown> = {},
    path = `${PAGE}/12/comments`,
    headers: Record<string, string> = { Origin: ORIGIN },
  ) =>
    req
      .post(path)
      .set('Cookie', cookie)
      .set(headers)
      .type('form')
      .send({
        _csrf: token,
        key: KEY,
        state: 'active',
        page: '1',
        comment: 'Rejoined the group',
        ...body,
      });
  return { get, post, reader, stored, addComment, isLeadership };
}

describe('suspension comments: reading', () => {
  it.each(TABS)(
    '%s: every comment under the notes, with author and Pacific date, for a Moderator too',
    async (state, id) => {
      const { get, reader } = await setup(false, [
        comment({ recordId: id, body: 'first' }),
        comment({
          id: 2,
          recordId: id,
          body: 'second',
          authorId: '999999999999999999',
          createdAt: new Date('2026-09-24T18:00:00Z'),
        }),
      ]);
      const res = await get(`${PAGE}?state=${state}`);
      expect(res.status).toBe(200);
      const notes =
        /<td data-label="Notes"[^>]*>([\s\S]*?)<\/td>/.exec(res.text)?.[1] ??
        '';
      expect(words(notes)).toBe(
        'the reason first Hai &lt;i&gt; , Sep 22, 2026 second staff member , Sep 24, 2026',
      );
      expect(res.text).not.toContain('Add a comment');
      expect(reader.listComments).toHaveBeenCalledTimes(1);
      expect(reader.listComments).toHaveBeenCalledWith([id]);
    },
  );

  it('a full page asks for its comments once', async () => {
    const reader = fakeSuspensions({
      past: Array.from({ length: 60 }, () => suspensionRow()),
    });
    const { req } = await makeApp({
      now: () => PAGE_NOW.getTime(),
      protectedRoutes: (r) =>
        registerAllProtectedRoutes(r, {
          organizer: fakeOrganizerDeps(),
          pages: fakePageDeps({ suspensions: async () => reader }),
        }),
    });
    const cookie = await signIn(req);
    await req.get(`${PAGE}?state=past`).set('Cookie', cookie);
    expect(reader.listComments).toHaveBeenCalledTimes(1);
    expect(reader.listComments.mock.calls[0][0]).toHaveLength(50);
  });

  it('escapes the text and keeps its line breaks', async () => {
    const { get } = await setup(false, [
      comment({ body: 'one\n</bdi><script>alert(1)</script>\u202e' }),
    ]);
    const res = await get(PAGE);
    expect(res.text).toContain(
      '<bdi>one\n&lt;/bdi&gt;&lt;script&gt;alert(1)&lt;/script&gt;\u202e</bdi>',
    );
    expect(res.text).not.toContain('<script>alert(1)');
    expect(STYLE.value).toContain(
      '.rec-comment-text bdi{white-space:pre-wrap}',
    );
  });

  it.each(TABS)(
    '%s: a failed read still shows the record, with a message for the comments',
    async (state, id) => {
      const { get, reader } = await setup(true);
      reader.listComments.mockRejectedValue(new Error('password=hunter2'));
      const res = await get(`${PAGE}?state=${state}`);
      expect(res.status).toBe(200);
      const text = words(res.text);
      expect(text).toContain(`#${id}`);
      expect(text).toContain('the reason Comments could not be loaded.');
      expect(res.text).not.toContain('hunter2');
    },
  );
});

describe('suspension comments: adding', () => {
  it.each(TABS)(
    '%s: Leadership gets the form, carrying the tab and page',
    async (state, id) => {
      const { get } = await setup(true);
      const res = await get(`${PAGE}?state=${state}`);
      const form =
        new RegExp(
          `<form method="post" action="${suspensionCommentsPath(id)}">[\\s\\S]*?</form>`,
        ).exec(res.text)?.[0] ?? '';
      expect(form).toContain(`name="state" value="${state}"`);
      expect(form).toContain('name="page" value="1"');
      expect(form).toMatch(/name="key" value="[0-9a-f-]{36}"/);
      expect(form).toContain(`maxlength="${SUSPENSION_COMMENT_MAX}"`);
      expect(form).toContain('required');
    },
  );

  it('the voided tab still offers no Edit date and no Add a suspension', async () => {
    const { get } = await setup(true);
    const res = await get(`${PAGE}?state=voided`);
    expect(res.text).not.toContain('Edit date');
    expect(res.text).not.toContain('Add a suspension');
  });

  it.each(TABS)(
    '%s: saves as the session user and returns to the same tab and page',
    async (state, id) => {
      const { post, addComment, get, isLeadership } = await setup(true);
      const res = await post(
        { state, page: '2', actor: '999999999999999999', authorId: LEAD },
        `${PAGE}/${id}/comments`,
      );
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe(
        `${PAGE}?state=${state}&page=2&comment=saved&record=${id}`,
      );
      expect(isLeadership).toHaveBeenCalled();
      expect(addComment).toHaveBeenCalledWith({
        recordId: id,
        body: 'Rejoined the group',
        authorId: USER,
        submissionKey: KEY,
      });
      const landed = await get(res.headers.location);
      expect(words(landed.text)).toContain(
        `Comment saved on suspension #${id}.`,
      );
    },
  );

  it('junk state and page fall back; nothing of them is echoed', async () => {
    const { post } = await setup(true);
    const res = await post({ state: 'https://evil.example', page: '<b>' });
    expect(res.headers.location).toBe(
      `${PAGE}?state=active&page=1&comment=saved&record=12`,
    );
  });

  it('a double submit is stored once, and both answers say saved', async () => {
    const { post, stored } = await setup(true);
    const [a, b] = await Promise.all([post(), post()]);
    expect(a.headers.location).toContain('comment=saved');
    expect(b.headers.location).toBe(a.headers.location);
    expect(stored.size).toBe(1);
  });

  it('a Moderator is refused by the server', async () => {
    const { post, addComment } = await setup(false);
    const res = await post({ state: 'past', page: '2' });
    expect(res.headers.location).toBe(
      `${PAGE}?state=past&page=2&comment=not-leadership`,
    );
    expect(addComment).not.toHaveBeenCalled();
  });

  it('a bad CSRF token, a foreign Origin or a cross-site fetch is refused', async () => {
    const { post, addComment, isLeadership } = await setup(true);
    const path = `${PAGE}/12/comments`;
    expect((await post({ _csrf: 'nope' })).status).toBe(403);
    expect(
      (await post({}, path, { Origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect(
      (await post({}, path, { Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site' }))
        .status,
    ).toBe(403);
    expect(isLeadership).not.toHaveBeenCalled();
    expect(addComment).not.toHaveBeenCalled();
  });

  it('blank text, a missing key and repeated fields are refused', async () => {
    const { post, addComment } = await setup(true);
    for (const [body, code] of [
      [{ comment: ' \n ' }, 'blank'],
      [{ key: '' }, 'invalid'],
      [{ comment: ['a', 'b'] }, 'invalid'],
      [{ key: [KEY, KEY] }, 'invalid'],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await post(body);
      expect(res.headers.location).toBe(
        `${PAGE}?state=active&page=1&comment=${code}`,
      );
    }
    expect(addComment).not.toHaveBeenCalled();
  });

  it('text that is too long comes back in the form, escaped, with its key', async () => {
    const { post, addComment } = await setup(true);
    const long = `</textarea><script>${'x'.repeat(SUSPENSION_COMMENT_MAX)}`;
    const res = await post({ comment: long, state: 'past', page: '2' });
    expect(res.status).toBe(422);
    expect(words(res.text)).toContain(COMMENT_MESSAGES['too-long']);
    expect(res.text).toContain('&lt;/textarea&gt;&lt;script&gt;xxx');
    expect(res.text).not.toContain('</textarea><script>x');
    expect(res.text).toContain(`name="key" value="${KEY}"`);
    expect(res.text).toContain(`href="${PAGE}?state=past&amp;page=2"`);
    expect(addComment).not.toHaveBeenCalled();
  });

  it('a failed save or an unreachable Discord keeps the text for another try', async () => {
    const failed = await setup(true);
    failed.addComment.mockRejectedValueOnce(new Error('password=hunter2'));
    const res = await failed.post({ state: 'past', page: '2' });
    expect(res.status).toBe(503);
    expect(res.text).toContain('Rejoined the group</textarea>');
    expect(res.text).toContain(`name="key" value="${KEY}"`);
    expect(res.text).not.toContain('hunter2');

    const down = await setup(new Error('discord down'));
    const refused = await down.post();
    expect(refused.status).toBe(503);
    expect(words(refused.text)).toContain(
      COMMENT_MESSAGES['leadership-unavailable'],
    );
    expect(refused.text).toContain('Rejoined the group</textarea>');
    expect(down.addComment).not.toHaveBeenCalled();
  });

  it('a junk id is a 404; junk result codes show nothing', async () => {
    const { post, get } = await setup(true);
    expect((await post({}, `${PAGE}/abc/comments`)).status).toBe(404);
    const junk = await get(`${PAGE}?comment=%3Cb%3Ex&record=12`);
    expect(junk.text).not.toContain('<b>x');
    expect(words(junk.text)).not.toContain('Comment saved');
    const badId = await get(`${PAGE}?comment=saved&record=1e3`);
    expect(words(badId.text)).toContain('Comment saved.');
    expect(badId.text).not.toContain('#1e3');
  });
});
