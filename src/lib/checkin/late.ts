import { CheckinPerson, CheckinView, personOf } from './service.js';
import type { CheckinMark, HostAnswer } from './types.js';

/**
 * What only the Leadership Team may still correct: any mark once check-in
 * has closed, and the mark of someone who has left the going list, from the
 * moment check-in opens. Whether the viewer is on the team right now is the
 * route's to ask (checkinRoutes.ts), and nothing here widens what a host may
 * do (allowedAnswers, canUndo).
 *
 * Only a mark that is there can be corrected. Nobody gets a first mark this
 * way, so a mark that is taken away stays away.
 */

/** Someone who was marked and then left the going list. */
const whoLeft = (
  view: CheckinView,
  memberId: string,
): CheckinPerson | undefined => {
  const people = view.phase === 'before' ? [] : view.leftList;
  return people.find((p) => p.memberId === memberId);
};

/** The person whose mark is leadership's to correct now, if it is. */
export function lateMark(
  view: CheckinView,
  memberId: string,
): CheckinPerson | undefined {
  const left = whoLeft(view, memberId);
  if (left || view.phase !== 'closed') {
    return left;
  }
  const person = personOf(view, memberId)?.person;
  return person?.mark ? person : undefined;
}

/**
 * The answers leadership may correct it to. Here or No-show, whatever the
 * question was at the door: nobody is standing beside the photo any more, so
 * neither photo answer can be given. Changing a match to one of these takes
 * the match back. Nobody corrects their own mark.
 */
export function lateAnswers(
  view: CheckinView,
  memberId: string,
  viewerId: string,
): HostAnswer[] {
  const theirs = memberId !== viewerId && lateMark(view, memberId);
  return theirs ? ['here', 'no-show'] : [];
}

/**
 * Whether leadership may take the mark away: only from someone who left the
 * list, also after Finish. On the list, a finished check-in has an answer
 * for everyone, and a mark taken away after closing could not be given again.
 */
export const canRemoveLate = (
  view: CheckinView,
  memberId: string,
  viewerId: string,
): boolean => memberId !== viewerId && whoLeft(view, memberId) !== undefined;

/** Whether this mark was made once check-in had closed. */
export const isLateCorrection = (
  view: CheckinView,
  mark: CheckinMark | null,
): boolean =>
  mark !== null && mark.markedAt.getTime() >= view.closesAt.getTime();
