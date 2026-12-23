import { describe, expect, it } from 'vitest';

import {
  GUIDE_SECTIONS,
  QUIZ_QUESTIONS,
  gradeQuiz,
} from '../../../src/lib/hostingPath/quiz.js';

const right = () =>
  Object.fromEntries(QUIZ_QUESTIONS.map((q) => [q.id, String(q.correct)]));

describe('the guide and its questions', () => {
  it('has four sections of 4 to 6 points, and nine questions', () => {
    expect(GUIDE_SECTIONS.map((s) => s.title)).toEqual([
      'What hosts do',
      'Planning',
      'Welcoming people',
      'Money, cancellations and problems',
    ]);
    for (const { points } of GUIDE_SECTIONS) {
      expect(points.length).toBeGreaterThanOrEqual(4);
      expect(points.length).toBeLessThanOrEqual(6);
    }
    expect(GUIDE_SECTIONS.map((s) => s.questions.length)).toEqual([3, 2, 2, 2]);
  });

  it('every question has 3 different answers and a valid correct one', () => {
    for (const { questions } of GUIDE_SECTIONS) {
      for (const q of questions) {
        expect(new Set(q.answers.map((a) => a.text)).size, q.id).toBe(3);
        expect(q.answers[q.correct], q.id).toBeTruthy();
      }
    }
  });

  it('ids are unique across sections and questions', () => {
    const ids = [
      ...GUIDE_SECTIONS.map((s) => s.id),
      ...QUIZ_QUESTIONS.map((q) => q.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the correct answers use every place, in no repeating pattern', () => {
    const places = QUIZ_QUESTIONS.map((q) => q.correct);
    expect(new Set(places).size).toBe(3);
    for (let period = 1; period <= places.length / 2; period += 1) {
      const repeats = places
        .slice(period)
        .every((place, i) => place === places[i]);
      expect(repeats, `repeats every ${period}`).toBe(false);
    }
  });

  it('the wrong answers keep their approved wording', () => {
    expect(
      QUIZ_QUESTIONS.map((q) =>
        q.answers
          .filter((_, i) => i !== q.correct)
          .map((a) => a.text)
          .sort(),
      ),
    ).toEqual([
      ['Raise the limit by one', 'Tell them to just show up'],
      [
        'Ignore it unless it happens twice',
        'Keep it to yourself so nobody is embarrassed',
      ],
      ['Call them out in the event comments', 'Nothing, it happens'],
      ['At least three months', 'The day before'],
      ['A big event with prepaid tickets', 'A weekend trip'],
      ['Message them after the event', 'Wait for them to join in'],
      ['Asking them to help you', 'Introducing them to new people'],
      ['The group', 'The leadership team'],
      ['Delete the event', "Leave it up and don't go"],
    ]);
  });

  // The approved wording: question, then the correct answer.
  it('the approved correct answers are the ones marked correct', () => {
    expect(
      QUIZ_QUESTIONS.map((q) => [q.text, q.answers[q.correct].text]),
    ).toEqual([
      [
        'Your event is full and a friend asks you to raise the limit for them. What do you do?',
        'Point them to the waitlist',
      ],
      [
        'Someone at your event is making others uncomfortable. What do you do?',
        'Calm things down if you feel safe, then tell the Organizers',
      ],
      [
        "Someone RSVP'd yes and didn't come. What do you do?",
        'Mark them as a no-show on Meetup',
      ],
      ['How far ahead should you suggest an event?', 'At least a week'],
      ['What makes a good first event?', 'Something small that you know well'],
      [
        'Someone new is standing alone. What do you do?',
        'Go say hi and bring them into a conversation',
      ],
      [
        'Half the people there are your close friends. What should you avoid?',
        'Spending the whole time with them',
      ],
      [
        'You paid for tickets upfront and people back out. Who covers the loss?',
        'You do, as the host',
      ],
      [
        'You have to cancel. What do you do on Meetup?',
        'Add CANCELED to the title, post a comment, then cancel without deleting',
      ],
    ]);
  });

  it('every message says whether its answer is right, and none is used twice', () => {
    for (const q of QUIZ_QUESTIONS) {
      q.answers.forEach(({ message }, i) => {
        expect(message, q.id).toMatch(
          i === q.correct ? /^Correct\. [A-Z]/ : /^Not quite\. [A-Z]/,
        );
      });
    }
    const all = QUIZ_QUESTIONS.flatMap((q) => q.answers.map((a) => a.message));
    expect(new Set(all).size).toBe(27);
  });

  // A form opened before a deploy still sends the numbers it was made with.
  it('every question keeps its own form number, wherever it is asked', () => {
    expect(QUIZ_QUESTIONS.map((q) => [q.field, q.id])).toEqual([
      [1, 'full-event'],
      [2, 'uncomfortable'],
      [9, 'no-show'],
      [3, 'how-far-ahead'],
      [4, 'first-event'],
      [5, 'standing-alone'],
      [6, 'close-friends'],
      [7, 'who-pays'],
      [8, 'cancelling'],
    ]);
  });

  it('the guide says to mark no-shows', () => {
    expect(GUIDE_SECTIONS[0].points).toContain(
      "After the event, mark anyone who didn't come as a no-show on Meetup.",
    );
  });

  it('the words of every link are in the text that carries it', () => {
    const linked = [
      ...GUIDE_SECTIONS.flatMap((s) => s.points).filter(
        (point) => typeof point !== 'string',
      ),
      ...QUIZ_QUESTIONS.flatMap(({ link, answers }) => {
        const texts = answers.map(({ message }) => message);
        return link ? texts.map((text) => ({ text, link })) : [];
      }),
    ];
    expect(linked).toHaveLength(4);
    for (const { text, link } of linked) {
      expect(link.url).toBe(
        'https://www.meetup.com/1-5genasians/members/?op=leaders',
      );
      expect(text.toLowerCase()).toContain(link.words.toLowerCase());
    }
  });

  // The approved wording: each answer, then its message.
  it('every answer keeps its approved message', () => {
    expect(
      QUIZ_QUESTIONS.flatMap((q) => q.answers.map((a) => [a.text, a.message])),
    ).toEqual([
      [
        'Raise the limit by one',
        "Not quite. The limit helps you plan, and raising it for a friend isn't fair to people already waiting. " +
          'Point them to the waitlist.',
      ],
      [
        'Point them to the waitlist',
        "Correct. Waitlists move fast, especially close to the event, so it's worth joining.",
      ],
      [
        'Tell them to just show up',
        'Not quite. Anyone who comes without being on the Going list may be removed from the group right away. Point them to the waitlist.',
      ],
      [
        'Ignore it unless it happens twice',
        "Not quite. Don't wait for a second time. Calm things down if you feel safe, then tell the Organizers.",
      ],
      [
        'Keep it to yourself so nobody is embarrassed',
        'Not quite. The Organizers can only help if they know. Calm things down if you feel safe, then tell them.',
      ],
      [
        'Calm things down if you feel safe, then tell the Organizers',
        "Correct. Telling the Organizers means you don't have to handle it alone.",
      ],
      [
        'Nothing, it happens',
        'Not quite. No-shows take a spot from someone on the waitlist. Mark them on Meetup.',
      ],
      [
        'Mark them as a no-show on Meetup',
        'Correct. The leadership team uses these marks to warn people who keep missing events.',
      ],
      [
        'Call them out in the event comments',
        'Not quite. Keep it private. Mark them on Meetup and the leadership team follows up.',
      ],
      [
        'The day before',
        "Not quite. That's too late for people to plan. Suggest it at least a week before.",
      ],
      [
        'At least three months',
        "Not quite. You don't need that long. At least a week before is enough.",
      ],
      [
        'At least a week',
        'Correct. That gives people time to plan, and gives you time to make reservations.',
      ],
      [
        'Something small that you know well',
        'Correct. A restaurant is an easy first choice. Save big events and prepaid tickets for later. ' +
          "If it's a restaurant, make a reservation.",
      ],
      [
        'A big event with prepaid tickets',
        'Not quite. If people back out, you cover the loss. Start with something small that you know well.',
      ],
      [
        'A weekend trip',
        'Not quite. A trip is a lot to plan the first time. Start with something small that you know well.',
      ],
      [
        'Wait for them to join in',
        'Not quite. They may be shy. Go say hi and bring them into a conversation.',
      ],
      [
        'Go say hi and bring them into a conversation',
        'Correct. Ask about them, then introduce them to others who like the same things.',
      ],
      [
        'Message them after the event',
        "Not quite. By then the event is over. Go say hi while you're both there.",
      ],
      [
        'Spending the whole time with them',
        'Correct. Your friends can help too. Ask them to welcome new people.',
      ],
      [
        'Introducing them to new people',
        "Not quite. That's a good thing to do. Avoid spending the whole time with them.",
      ],
      [
        'Asking them to help you',
        'Not quite. Asking for help is fine. Avoid spending the whole time with them.',
      ],
      [
        'The group',
        "Not quite. The group won't pay you back. The host covers any loss, so ask people to buy their own tickets if you can.",
      ],
      [
        'The leadership team',
        "Not quite. The leadership team won't pay you back. The host covers any loss, so ask people to buy their own tickets if you can.",
      ],
      [
        'You do, as the host',
        'Correct. If you can, ask people to buy their own tickets, and set a cutoff date for cancellations.',
      ],
      [
        'Delete the event',
        "Not quite. If you delete it, people can't see your updates. Add CANCELED to the title, post a comment, then cancel it.",
      ],
      [
        'Add CANCELED to the title, post a comment, then cancel without deleting',
        'Correct. Before you cancel, see if another host can take over. If not, cancel as early as you can.',
      ],
      [
        "Leave it up and don't go",
        'Not quite. People would still show up. Add CANCELED to the title, post a comment, then cancel it.',
      ],
    ]);
  });
});

describe('gradeQuiz', () => {
  it('all correct passes', () => {
    expect(gradeQuiz(right())).toEqual({
      passed: true,
      wrong: [],
      missing: [],
    });
  });

  it('one wrong does not pass and names it', () => {
    const [q] = QUIZ_QUESTIONS;
    expect(
      gradeQuiz({ ...right(), [q.id]: String((q.correct + 1) % 3) }),
    ).toEqual({ passed: false, wrong: [q.id], missing: [] });
  });

  it.each([undefined, '', '3', '-1', '01', ' 0', 'x', '1.0'])(
    'the answer %j is missing, never a pass',
    (value) => {
      const [, q] = QUIZ_QUESTIONS;
      expect(gradeQuiz({ ...right(), [q.id]: value })).toEqual({
        passed: false,
        wrong: [],
        missing: [q.id],
      });
    },
  );

  it('no answers at all: every question is missing', () => {
    expect(gradeQuiz({}).missing).toHaveLength(9);
    expect(gradeQuiz({}).passed).toBe(false);
  });
});
