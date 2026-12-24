import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostAnswer,
  CohostComment,
  CohostRequest,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, html, memberText } from '../html.js';
import { plural } from './cohostKit.js';
import { dateLabel, timeLabel } from './hostPageKit.js';

/** Messages always in the open; earlier ones are behind one click. */
const SHOWN = 3;

/** What the conversation needs of a request, here and on leadership's Co-hosting page. */
type ThreadRequest = Pick<
  CohostRequest,
  | 'meetupMemberId'
  | 'memberName'
  | 'note'
  | 'decisionNote'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
>;
type ThreadEvent = Pick<HostEvent, 'hosts'> | undefined;

interface Message {
  author: string;
  label: SafeHtml | '';
  at: Date;
  body: string;
}

/**
 * The conversation, oldest first: the volunteer's note, the comments, and
 * the host's note with their answer. With equal times they stay in that order.
 */
function messagesOf(
  request: ThreadRequest,
  comments: CohostComment[],
  answer: CohostAnswer | undefined,
  hostName: string,
): Message[] {
  const volunteer = html`<span class="badge neutral">Volunteer</span>`;
  const messages: Message[] = comments.map((c) => ({
    author: c.authorName,
    label: c.authorId === request.meetupMemberId ? volunteer : '',
    at: c.createdAt,
    body: c.body,
  }));
  if (request.note) {
    messages.unshift({
      author: request.memberName,
      label: volunteer,
      at: request.createdAt,
      body: request.note,
    });
  }
  if (request.decisionNote) {
    messages.push({
      author: hostName,
      label:
        request.status === 'declined'
          ? html`<span class="badge neutral">Declined</span>`
          : html`<span class="badge ok">Accepted</span>`,
      // Every answer is in the history; the other time is only a safe guess.
      at: answer?.at ?? request.updatedAt,
      body: request.decisionNote,
    });
  }
  return messages.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** The name of whoever answered, from what the page has read already. */
function nameOfHost(
  id: string | undefined,
  viewer: { userId: string; username: string } | undefined,
  comments: CohostComment[],
  event: ThreadEvent,
): string {
  if (viewer !== undefined && id === viewer.userId) {
    return viewer.username;
  }
  return (
    event?.hosts.find((h) => h.id === id)?.name ||
    comments.find((c) => c.authorId === id)?.authorName ||
    'A host'
  );
}

const messageHtml = ({ author, label, at, body }: Message) =>
  html`<p>
      <strong>${memberText(author)}</strong>
      ${label}
      <span class="muted"
        >${dateLabel(at.toISOString())}, ${timeLabel(at.toISOString())}</span
      >
    </p>
    <p class="desc-text">${memberText(body)}</p>`;

/**
 * The last SHOWN messages, with the earlier ones closed above them. `viewer`
 * is who is signed in on the host site, by Meetup id.
 */
export function conversation(
  { request, event }: { request: ThreadRequest; event: ThreadEvent },
  comments: CohostComment[],
  answer: CohostAnswer | undefined,
  viewer?: { userId: string; username: string },
): SafeHtml {
  const hostName = nameOfHost(answer?.by, viewer, comments, event);
  const messages = messagesOf(request, comments, answer, hostName);
  const earlier = messages.slice(0, -SHOWN);
  return html`${
    earlier.length === 0
      ? ''
      : html`<details class="earlier">
          <summary>
            Show
            ${plural(earlier.length, 'earlier message', 'earlier messages')}
          </summary>
          ${earlier.map(messageHtml)}
        </details>`
  }
  ${messages.slice(-SHOWN).map(messageHtml)}`;
}
