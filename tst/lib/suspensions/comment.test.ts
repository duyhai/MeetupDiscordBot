import { describe, expect, it, vi } from 'vitest';

import type { AddCommentOutcome } from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import {
  CommentDeps,
  SUSPENSION_COMMENT_MAX,
  addSuspensionComment,
} from '../../../src/lib/suspensions/comment.js';

const LEAD = '223456789012345678';
const KEY = '11111111-1111-4111-8111-111111111111';

function setup(outcome: AddCommentOutcome = 'added') {
  const repo = { addComment: vi.fn(async () => outcome) };
  const deps = { repository: vi.fn(async () => repo) } satisfies CommentDeps;
  return { deps, repo };
}

const input = (overrides: Record<string, unknown> = {}) => ({
  actor: LEAD,
  leadershipConfirmed: true as const,
  id: 12,
  comment: 'Rejoined the group',
  submissionKey: KEY,
  ...overrides,
});

describe('addSuspensionComment', () => {
  it('stores the trimmed text with its line breaks, as the actor', async () => {
    const { deps, repo } = setup();
    expect(
      await addSuspensionComment(
        deps,
        input({ comment: ' one\r\n\r\ntwo \n' }),
      ),
    ).toEqual({ code: 'saved' });
    expect(repo.addComment).toHaveBeenCalledWith({
      recordId: 12,
      body: 'one\n\ntwo',
      authorId: LEAD,
      submissionKey: KEY,
    });
  });

  it('a form already stored reads as saved; an unknown record does not', async () => {
    expect(
      await addSuspensionComment(setup('duplicate').deps, input()),
    ).toEqual({ code: 'saved' });
    expect(
      await addSuspensionComment(setup('not-found').deps, input()),
    ).toEqual({ code: 'not-found' });
  });

  it('the limit counts characters as a person does', async () => {
    const { deps, repo } = setup();
    const full = '🙏'.repeat(SUSPENSION_COMMENT_MAX);
    expect(await addSuspensionComment(deps, input({ comment: full }))).toEqual({
      code: 'saved',
    });
    repo.addComment.mockClear();
    expect(
      await addSuspensionComment(deps, input({ comment: `${full}x` })),
    ).toEqual({ code: 'too-long' });
    expect(repo.addComment).not.toHaveBeenCalled();
  });

  it.each([
    [{ comment: '' }, 'blank'],
    [{ comment: undefined }, 'blank'],
    [{ comment: ' \r\n\t ' }, 'blank'],
    [{ comment: '\u200b\u202e\u00a0' }, 'blank'],
    [{ comment: ['a', 'b'] }, 'invalid'],
    [{ comment: 'a\u0000b' }, 'invalid'],
    [{ submissionKey: undefined }, 'invalid'],
    [{ submissionKey: 'x' }, 'invalid'],
    [{ submissionKey: [KEY] }, 'invalid'],
    [{ id: 0 }, 'invalid'],
    [{ id: 2 ** 31 }, 'invalid'],
    [{ actor: 'someone' }, 'invalid'],
    [{ leadershipConfirmed: false }, 'invalid'],
  ])('refuses %j as %s without touching the store', async (bad, code) => {
    const { deps } = setup();
    expect(await addSuspensionComment(deps, input(bad) as never)).toEqual({
      code,
    });
    expect(deps.repository).not.toHaveBeenCalled();
  });
});
