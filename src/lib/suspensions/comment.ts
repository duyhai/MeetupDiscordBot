/**
 * The dashboard's Add a comment on a suspension record. A comment is a
 * record only: it never touches the suspension's own row (notes, dates,
 * length, void state), counts nowhere, and is sent to no one.
 *
 * It is not posted to the moderation log either. The date edit posts there
 * because it changes what a suspension means and overwrites the old date; a
 * comment changes nothing, already carries its author and time, and cannot
 * be edited. Its text often names the member, which that log never does.
 */
import { Logger } from 'tslog';

import type { PostgresSuspensionRepository } from '../repositories/postgresSuspensionRepository.js';
import { codePoints, formText } from './add.js';

const logger = new Logger({ name: 'suspensionComment' });

/** Room for a short paragraph; twice the notes' limit. */
export const SUSPENSION_COMMENT_MAX = 1000;

export type CommentCode =
  'saved' | 'blank' | 'too-long' | 'not-found' | 'invalid';

export interface CommentDeps {
  repository(): Promise<Pick<PostgresSuspensionRepository, 'addComment'>>;
}

const DISCORD_ID = /^[0-9]{17,20}$/;
const MAX_SERIAL = 2 ** 31 - 1;
const SUBMISSION_KEY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Something a reader can see: not only spaces, control or zero-width characters. */
const VISIBLE = /[^\s\p{Z}\p{Cc}\p{Cf}]/u;

/** A form's submission key as crypto.randomUUID() writes it. */
export const isSubmissionKey = (value: unknown): value is string =>
  typeof value === 'string' && SUBMISSION_KEY.test(value);

/**
 * Adds one comment. The caller has already asked Discord live that `actor`
 * holds the 1.5 Leadership Team role (this takes no other path in).
 * `submissionKey` is the form's: the same text sent again with it (a double
 * click, a resent page) answers `saved` and stores nothing more. A
 * repository error propagates; the route answers it.
 */
export async function addSuspensionComment(
  deps: CommentDeps,
  input: {
    actor: string;
    leadershipConfirmed: true;
    id: number;
    comment: unknown;
    submissionKey: unknown;
  },
): Promise<{ code: CommentCode }> {
  const body = formText(input.comment);
  if (
    input.leadershipConfirmed !== true ||
    typeof input.actor !== 'string' ||
    !DISCORD_ID.test(input.actor) ||
    !Number.isSafeInteger(input.id) ||
    input.id < 1 ||
    input.id > MAX_SERIAL ||
    !isSubmissionKey(input.submissionKey) ||
    body === undefined
  ) {
    return { code: 'invalid' };
  }
  if (!VISIBLE.test(body)) {
    return { code: 'blank' };
  }
  if (codePoints(body) > SUSPENSION_COMMENT_MAX) {
    return { code: 'too-long' };
  }
  const outcome = await (
    await deps.repository()
  ).addComment({
    recordId: input.id,
    body,
    authorId: input.actor,
    submissionKey: input.submissionKey,
  });
  if (outcome === 'not-found') {
    return { code: 'not-found' };
  }
  if (outcome === 'added') {
    logger.info(`Comment added to suspension #${input.id}`);
  }
  return { code: 'saved' };
}
